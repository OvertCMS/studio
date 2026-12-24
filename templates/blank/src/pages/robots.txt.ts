import { fetchDeliveryText, getVisibility } from "../lib/cms";

export async function GET() {
  const res = await fetchDeliveryText("/robots.txt");
  if (res.ok && res.body.trim()) {
    return new Response(res.body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const vis = await getVisibility();
  const allow = !vis._fallback && vis.seo?.allowIndexing !== false;
  const body = allow ? "User-agent: *\nAllow: /\n" : "User-agent: *\nDisallow: /\n";
  return new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
