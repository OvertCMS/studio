import { fetchDeliveryText, getVisibility } from "../lib/cms";

export async function GET() {
  const vis = await getVisibility();
  if (vis.aeo?.enabled === false || vis.aeo?.llmsTxtEnabled === false) {
    return new Response(null, { status: 404 });
  }
  const res = await fetchDeliveryText("/llms.txt");
  if (!res.ok) {
    return new Response(null, { status: 404 });
  }
  return new Response(res.body, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
