import { fetchDeliveryText, getVisibility, resolveCanonical } from "../lib/cms";

/** Static code-only routes to include alongside Core's published sitemap entries. */
const STATIC_ROUTES: string[] = ["/"];

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export async function GET() {
  const vis = await getVisibility();
  if (vis.seo?.sitemapEnabled === false) {
    return new Response(null, { status: 404 });
  }

  const coreRes = await fetchDeliveryText("/sitemap.xml");
  if (coreRes.status === 404) {
    return new Response(null, { status: 404 });
  }

  const baseUrl = (vis.site?.baseUrl || "").trim().replace(/\/+$/, "");
  const existingLocs = new Set<string>();
  const coreXml = coreRes.ok ? coreRes.body : "";
  for (const m of coreXml.matchAll(/<loc>([^<]+)<\/loc>/gi)) {
    const loc = m[1]?.trim();
    if (loc) existingLocs.add(loc.replace(/\/+$/, ""));
  }

  const extraEntries: string[] = [];
  if (baseUrl) {
    for (const route of STATIC_ROUTES) {
      const loc = resolveCanonical(baseUrl, route);
      if (!loc) continue;
      const key = loc.replace(/\/+$/, "");
      if (existingLocs.has(key)) continue;
      existingLocs.add(key);
      extraEntries.push(`  <url><loc>${escapeXml(loc)}</loc></url>`);
    }
  }

  let body: string;
  if (coreXml.includes("</urlset>")) {
    body = extraEntries.length ? coreXml.replace("</urlset>", `${extraEntries.join("\n")}\n</urlset>`) : coreXml;
  } else {
    body = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${extraEntries.join("\n")}${extraEntries.length ? "\n" : ""}</urlset>\n`;
  }
  return new Response(body, { headers: { "Content-Type": "application/xml; charset=utf-8" } });
}
