/**
 * The admin of the site's Core, for the Canvas's Admin tab (src/ai/ui/PreviewBrowser.tsx).
 *
 * - OvertCMS Cloud: a one-time signed link (`POST …/admin-sso`, 60 seconds), so the admin opens
 *   already signed in; the project's admin address if Cloud cannot make one.
 * - A Core in the desktop app: the address saved for the connection, else one found beside Core
 *   (server/desktop.rs, `GET /admin`); else Studio asks once and saves it. The admin's own sign-in
 *   then keeps it signed in (the Canvas keeps its cookies).
 * - Studio in a browser on its own Core: asked once, kept in this browser.
 */
import { activeCloudProject, cloudRequest, isCloudMode } from "./cloud";
import { currentSite } from "./api";
import { call, isDesktop } from "../desktop/desktop";

const WEB_KEY = "overtcms.studio.adminUrl";

const isHttp = (u: unknown): u is string => typeof u === "string" && /^https?:\/\//i.test(u);

/** The project's admin address, on the site in use when it is not the first one. */
function withSite(raw: string): string {
  const slug = currentSite();
  if (!slug || slug === "default") return raw;
  try {
    const u = new URL(raw);
    if (!u.searchParams.has("site")) u.searchParams.set("site", slug);
    return u.toString();
  } catch {
    return raw;
  }
}

export type AdminAddress = { url: string } | { ask: true } | { error: string };

export async function adminAddress(): Promise<AdminAddress> {
  if (isCloudMode()) {
    const p = activeCloudProject();
    if (!p) return { error: "Choose a project first." };
    try {
      const res = await cloudRequest(`/v1/orgs/${encodeURIComponent(p.orgId)}/projects/${encodeURIComponent(p.id)}/admin-sso`, { method: "POST" });
      if (res.ok) {
        const body = (await res.json()) as { url?: unknown };
        if (isHttp(body.url)) return { url: body.url };
      }
    } catch {
      // Cloud could not sign the link: the admin's own address, where it asks to sign in.
    }
    return isHttp(p.adminUrl) ? { url: withSite(p.adminUrl) } : { error: "This project has no admin address yet." };
  }
  if (isDesktop()) {
    const slug = currentSite();
    const q = slug ? `?site=${encodeURIComponent(slug)}` : "";
    const res = await call<{ url: string | null }>(`/admin${q}`).catch(() => ({ url: null }));
    return isHttp(res.url) ? { url: res.url } : { ask: true };
  }
  const saved = localStorage.getItem(WEB_KEY);
  return isHttp(saved) ? { url: saved } : { ask: true };
}

/** Remembers where the admin is (an address the person gave). */
export async function saveAdminAddress(url: string): Promise<string> {
  const clean = url.trim();
  const full = /^https?:\/\//i.test(clean) ? clean : `${/^(localhost|127\.0\.0\.1|\[::1\])/i.test(clean) ? "http" : "https"}://${clean}`;
  if (isDesktop()) {
    const res = await call<{ url: string }>("/admin", { method: "PUT", body: JSON.stringify({ url: full }) });
    return res.url;
  }
  new URL(full);
  localStorage.setItem(WEB_KEY, full);
  return full;
}
