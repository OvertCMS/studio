import { fetchDeliveryText, getVisibility } from "../lib/cms";

export async function GET() {
  const vis = await getVisibility();
  if (vis.seo?.rssEnabled === false) {
    return new Response(null, { status: 404 });
  }
  const res = await fetchDeliveryText("/rss.xml");
  if (!res.ok) {
    return new Response(null, { status: 404 });
  }
  return new Response(res.body, { headers: { "Content-Type": "application/rss+xml; charset=utf-8" } });
}
