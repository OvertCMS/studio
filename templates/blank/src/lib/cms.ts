/**
 * OvertCMS Core Delivery API client for Astro static sites.
 *
 * - Follows `hasMore` + `nextCursor` in `getCollection()` so large collections never stop at 20 items.
 * - Throws on Core network/5xx failures during publish builds (`OVERTCMS_BUILD_MODE=publish`) so an
 *   unreachable Core never ships an empty, indexable site.
 * - Caches `getVisibility()` per production build (`!import.meta.env.DEV`), never in dev mode.
 * - Normalizes canonical URLs and media URLs without leaking loopback Studio addresses into publish output.
 */

export interface PublicSiteInfo {
  slug: string;
  name: string;
  baseUrl?: string;
  defaultLocale?: string;
  locales?: string[];
}

export interface DeliveryVisibility {
  site: PublicSiteInfo;
  seo?: {
    allowIndexing?: boolean;
    titleTemplate?: string;
    defaultDescription?: string;
    defaultOgImageUrl?: string;
    twitterHandle?: string;
    sitemapEnabled?: boolean;
    rssEnabled?: boolean;
  };
  aeo?: {
    enabled?: boolean;
    summary?: string;
    llmsTxtEnabled?: boolean;
    llmsFullEnabled?: boolean;
    crawlerPolicy?: string;
  };
  jsonLd?: Record<string, unknown>[];
  endpoints?: Record<string, string>;
  /** True only when Core could not be reached in dev/preview mode (never true in publish builds). */
  _fallback?: boolean;
}

export interface DeliveryEntry<T = Record<string, unknown>> {
  id: string;
  postType: string;
  locale?: string;
  slug: string;
  publicUrl?: string;
  publishedAt?: string;
  updatedAt?: string;
  data: T;
}

export interface DeliveryCollectionPage<T = Record<string, unknown>> {
  items: DeliveryEntry<T>[];
  hasMore: boolean;
  nextCursor?: string;
}

const rawDelivery = (
  process.env.OVERTCMS_DELIVERY_URL ||
  (process.env.OVERTCMS_URL ? `${process.env.OVERTCMS_URL.replace(/\/+$/, "")}/delivery/v1` : "http://127.0.0.1:8080/delivery/v1")
).replace(/\/+$/, "");

const siteSlug = (process.env.OVERTCMS_SITE || "").trim();
const apiKey = (process.env.OVERTCMS_DELIVERY_API_KEY || "").trim();
const buildMode = (process.env.OVERTCMS_BUILD_MODE || (import.meta.env.DEV ? "dev" : "preview")).trim().toLowerCase();

export const IS_PUBLISH_BUILD = buildMode === "publish";
export const DELIVERY_URL = rawDelivery;
export const SITE_SLUG = siteSlug || "default";

/** Public Delivery URL safe to embed in client HTML (form actions, browser media URLs). */
export function publicDeliveryUrl(): string {
  const explicit = (process.env.OVERTCMS_PUBLIC_DELIVERY_URL || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  // In local Studio dev/preview, `/__site-draft/<secret>/` is read-only draft preview; route
  // client-side form POSTs through `/__site-delivery/` so submissions match public visitor behavior.
  if (rawDelivery.includes("/__site-draft/")) {
    return rawDelivery.replace(/\/__site-draft\/[^/]+\//, "/__site-delivery/");
  }
  return rawDelivery;
}

function buildHeaders(accept = "application/json"): Record<string, string> {
  const h: Record<string, string> = {};
  if (accept) h.Accept = accept;
  if (siteSlug) h["X-OvertCMS-Site"] = siteSlug;
  if (apiKey) h.Authorization = `Bearer ${apiKey}`;
  return h;
}

async function fetchWithRetry(url: string, headers: Record<string, string>, maxRetries = 3): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetch(url, { headers });
    if (res.status !== 429 || attempt >= maxRetries) return res;
    const retryAfter = Number(res.headers.get("retry-after"));
    const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 5000) : 400 * (attempt + 1);
    await new Promise((r) => setTimeout(r, waitMs));
    attempt++;
  }
}

async function fetchJson<T>(path: string, { allowNotFound = true }: { allowNotFound?: boolean } = {}): Promise<T | null> {
  const url = `${DELIVERY_URL}${path}`;
  let res: Response;
  try {
    res = await fetchWithRetry(url, buildHeaders("application/json"));
  } catch (err) {
    if (IS_PUBLISH_BUILD) {
      throw new Error(`OvertCMS Core unreachable during publish build (${path}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return null;
  }
  if (res.status === 404 && allowNotFound) return null;
  if (!res.ok) {
    if (IS_PUBLISH_BUILD) {
      throw new Error(`OvertCMS Core returned HTTP ${res.status} for ${path} during publish build.`);
    }
    return null;
  }
  return (await res.json()) as T;
}

export interface DeliveryTextResult {
  ok: boolean;
  status: number;
  body: string;
}

/** Fetches a Core Delivery text/XML artifact, distinguishing 404 (disabled) from network/error failures. */
export async function fetchDeliveryText(path: string): Promise<DeliveryTextResult> {
  const url = `${DELIVERY_URL}${path}`;
  let res: Response;
  try {
    res = await fetchWithRetry(url, buildHeaders(""));
  } catch (err) {
    if (IS_PUBLISH_BUILD) {
      throw new Error(`OvertCMS Core unreachable during publish build (${path}): ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: false, status: 0, body: "" };
  }
  if (res.status === 404) {
    return { ok: false, status: 404, body: "" };
  }
  if (!res.ok) {
    if (IS_PUBLISH_BUILD) {
      throw new Error(`OvertCMS Core returned HTTP ${res.status} for ${path} during publish build.`);
    }
    return { ok: false, status: res.status, body: "" };
  }
  return { ok: true, status: res.status, body: await res.text() };
}

let cachedVisibility: Promise<DeliveryVisibility> | null = null;

/** Where this build will be live (set by the host for a publish build), for a Core that has no site address yet. */
const liveUrl = (process.env.SITE_URL || "").trim().replace(/\/+$/, "");

async function loadVisibility(): Promise<DeliveryVisibility> {
  const vis = await readVisibility();
  return !vis.site.baseUrl && liveUrl ? { ...vis, site: { ...vis.site, baseUrl: liveUrl } } : vis;
}

async function readVisibility(): Promise<DeliveryVisibility> {
  const vis = await fetchJson<DeliveryVisibility>("/visibility");
  if (vis?.site?.name) return vis;
  const site = await fetchJson<PublicSiteInfo>("/site");
  if (site?.name) {
    return {
      site,
      seo: { allowIndexing: true, sitemapEnabled: true, rssEnabled: true },
      aeo: { enabled: true, llmsTxtEnabled: true, llmsFullEnabled: true },
      jsonLd: [],
    };
  }
  if (IS_PUBLISH_BUILD) {
    throw new Error("OvertCMS Core did not return /visibility or /site during publish build.");
  }
  // Dev/preview fallback only: NEVER mark fallback pages indexable.
  return {
    site: { slug: SITE_SLUG, name: "My Site", defaultLocale: "en", locales: ["en"] },
    seo: { allowIndexing: false, sitemapEnabled: false, rssEnabled: false },
    aeo: { enabled: false, llmsTxtEnabled: false, llmsFullEnabled: false },
    jsonLd: [],
    _fallback: true,
  };
}

/** Returns Core Visibility + site metadata, cached once per static production build (never in dev). */
export async function getVisibility(): Promise<DeliveryVisibility> {
  if (import.meta.env.DEV) {
    return loadVisibility();
  }
  if (!cachedVisibility) {
    cachedVisibility = loadVisibility().catch((err) => {
      cachedVisibility = null;
      throw err;
    });
  }
  return cachedVisibility;
}

function mergeQuery(baseQuery: string, extra: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams(baseQuery.startsWith("?") ? baseQuery.slice(1) : baseQuery);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== "") params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

/** Fetches one cursor page of a collection (for paginated archives). */
export async function getCollectionPage<T = Record<string, unknown>>(
  postType: string,
  query = "",
  opts?: { limit?: number; cursor?: string },
): Promise<DeliveryCollectionPage<T>> {
  const qs = mergeQuery(query, { limit: opts?.limit, cursor: opts?.cursor });
  const data = await fetchJson<{ items?: DeliveryEntry<T>[]; hasMore?: boolean; nextCursor?: string }>(
    `/${encodeURIComponent(postType)}${qs}`,
  );
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    hasMore: Boolean(data?.hasMore && data?.nextCursor),
    nextCursor: data?.nextCursor || undefined,
  };
}

/**
 * Fetches ALL entries of a collection by following `hasMore` + `nextCursor` automatically.
 * Safety-capped at `maxPages` (default 100 pages * 100 items = 10,000 entries).
 */
export async function getCollection<T = Record<string, unknown>>(
  postType: string,
  query = "",
  maxPages = 100,
): Promise<DeliveryEntry<T>[]> {
  const all: DeliveryEntry<T>[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const res = await getCollectionPage<T>(postType, query, { limit: 100, cursor });
    all.push(...res.items);
    if (!res.hasMore || !res.nextCursor || seenCursors.has(res.nextCursor)) break;
    seenCursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return all;
}

export async function getEntry<T = Record<string, unknown>>(
  postType: string,
  idOrSlug: string,
  query = "",
): Promise<DeliveryEntry<T> | null> {
  const qs = query ? (query.startsWith("?") ? query : `?${query}`) : "";
  const data = await fetchJson<{ entry?: DeliveryEntry<T> }>(
    `/${encodeURIComponent(postType)}/${encodeURIComponent(idOrSlug)}${qs}`,
  );
  return data?.entry ?? null;
}

export async function getSingleton<T = Record<string, unknown>>(
  slug: string,
  query = "",
): Promise<DeliveryEntry<T> | null> {
  const qs = query ? (query.startsWith("?") ? query : `?${query}`) : "";
  const data = await fetchJson<{ entry?: DeliveryEntry<T> }>(`/singletons/${encodeURIComponent(slug)}${qs}`);
  return data?.entry ?? null;
}

/** Resolves a media asset ID, relative `/delivery/v1/media/...` path, or absolute URL cleanly. */
export function mediaUrl(assetIdOrUrl?: string | null, baseUrl?: string | null): string | null {
  const raw = (assetIdOrUrl || "").trim();
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  const originBase = (baseUrl || "").trim().replace(/\/+$/, "");
  // Core's own media path: always from Core, wherever the site itself is hosted.
  if (raw.startsWith("/delivery/v1/")) return `${publicDeliveryUrl()}${raw.slice("/delivery/v1".length)}`;
  if (raw.startsWith("/")) {
    if (originBase) return `${originBase}${raw}`;
    try {
      return `${new URL(publicDeliveryUrl()).origin}${raw}`;
    } catch {
      return raw;
    }
  }
  return `${publicDeliveryUrl()}/media/${encodeURIComponent(raw)}`;
}

export function formMetaUrl(formSlug: string): string {
  const qs = siteSlug && siteSlug !== "default" ? `?site=${encodeURIComponent(siteSlug)}` : "";
  return `${publicDeliveryUrl()}/forms/${encodeURIComponent(formSlug)}${qs}`;
}

export function formSubmitUrl(formSlug: string): string {
  const qs = siteSlug && siteSlug !== "default" ? `?site=${encodeURIComponent(siteSlug)}` : "";
  return `${publicDeliveryUrl()}/forms/${encodeURIComponent(formSlug)}/submissions${qs}`;
}

/** Normalizes a canonical URL consistently with Astro `trailingSlash: "never"` and Core's sitemap. */
export function resolveCanonical(baseUrl: string | undefined, pathname: string): string | null {
  const base = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) return null;
  const normalized = ("/" + pathname).replace(/\/+/g, "/").replace(/\/+$/, "") || "/";
  return normalized === "/" ? `${base}/` : `${base}${normalized}`;
}

/** Serializes JSON-LD safely so `<` / `>` / line separators can never break out of `<script>`. */
export function safeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
