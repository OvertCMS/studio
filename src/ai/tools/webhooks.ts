/**
 * Webhooks after they exist: what was delivered, sending a failed delivery again, and switching a
 * webhook on or off or giving it a new signing secret. Payloads and secrets never reach the model.
 */
import type { WebhookDelivery } from "../../lib/types";
import { by, call, int, obj, quote, scoped, str, text, ToolError, whenText, type Scope, type ToolDef, type ToolEnv } from "./kit";

/** Core's delivery states (domain/outbox.go). */
export const DELIVERY_STATUSES = ["pending", "in_flight", "delivered", "failed", "dead_letter"] as const;
const REPLAYABLE = new Set(["failed", "dead_letter"]);

/** A delivery as the model sees it: what happened, never the payload or the address it went to. */
const delivery = (d: WebhookDelivery) => ({
  id: d.id,
  event: d.eventType,
  status: d.status,
  httpStatus: d.httpStatus ?? null,
  attempts: `${d.attempts} of ${d.maxAttempts}`,
  error: d.lastError ? quote(d.lastError, 200) : null,
  createdAt: d.createdAt,
  ...(d.deliveredAt ? { deliveredAt: d.deliveredAt } : {}),
  ...(d.status === "pending" || d.status === "failed" ? { nextAttemptAt: d.nextAttemptAt } : {}),
});

const hook = (env: ToolEnv, id: unknown) => call(env.api.webhooks.get(text(id)));

export const listWebhookDeliveries: ToolDef = {
  name: "list_webhook_deliveries",
  tier: "read",
  description: "A webhook's recent deliveries, newest first: event, status (pending, in_flight, delivered, failed, dead_letter), HTTP status, attempts, last error. Payloads are never shown.",
  input_schema: obj({ webhookId: str("The webhook id (list_webhooks)."), status: { type: "string", enum: [...DELIVERY_STATUSES], description: "Only deliveries in this state." }, limit: int("At most this many (default 20, at most 100).", 1) }, ["webhookId"]),
  allowed: by("webhooks.read"),
  describe: () => "Listed webhook deliveries",
  run: async (env, i) => {
    const [h, page] = await Promise.all([hook(env, i.webhookId), call(env.api.webhooks.deliveries(text(i.webhookId), { ...(i.status ? { status: text(i.status) } : {}), limit: Math.min(typeof i.limit === "number" ? i.limit : 20, 100) }))]);
    return { output: { webhook: h.name, enabled: h.enabled, deliveries: page.items.map(delivery), more: page.hasMore }, summary: `Listed ${page.items.length} deliveries of ${h.name}` };
  },
};

export const replayWebhookDelivery: ToolDef = {
  name: "replay_webhook_delivery",
  tier: "draft",
  description: "Sends a failed or dead-letter delivery to its webhook again (list_webhook_deliveries). The webhook must be switched on.",
  input_schema: obj({ webhookId: str("The webhook id."), deliveryId: str("The delivery id (list_webhook_deliveries).") }, ["webhookId", "deliveryId"]),
  allowed: by("webhooks.change"),
  describe: () => "Resent a webhook delivery",
  run: async (env, i) => {
    const h = await hook(env, i.webhookId);
    if (!h.enabled) throw new ToolError(`${h.name} is switched off, so nothing can be sent to it. Switch it on first (update_webhook with enabled: true).`);
    const want = text(i.deliveryId);
    const pages = await Promise.all(["failed", "dead_letter"].map((status) => call(env.api.webhooks.deliveries(h.id, { status, limit: 100 }))));
    let d = pages.flatMap((p) => p.items).find((x) => x.id === want);
    if (!d) {
      const any = (await call(env.api.webhooks.deliveries(h.id, { limit: 100 }))).items.find((x) => x.id === want);
      if (any && !REPLAYABLE.has(any.status)) throw new ToolError(`That delivery is ${any.status}: only failed or dead-letter deliveries can be sent again.`);
      d = any;
    }
    if (!d) throw new ToolError(`No delivery "${want}" among ${h.name}'s recent deliveries. Use list_webhook_deliveries.`);
    const replayed = await call(env.api.webhooks.replay(h.id, d.id));
    return { output: delivery(replayed), summary: `Resent a delivery to ${h.name}` };
  },
};

export const updateWebhook: ToolDef = {
  name: "update_webhook",
  tier: "draft",
  description:
    "Switches a webhook on or off, or gives it a new signing secret (the old one stops working; the receiving service needs the new one, which is shown to the person, never to you).",
  input_schema: obj({ id: str("The webhook id (list_webhooks)."), enabled: { type: "boolean", description: "true switches it on, false off." }, rotateSecret: { type: "boolean", description: "true makes a new signing secret." } }, ["id"]),
  allowed: by("webhooks.change"),
  describe: () => "Updated a webhook",
  run: async (env, i) => {
    const h = await hook(env, i.id);
    const enabled = typeof i.enabled === "boolean" && i.enabled !== h.enabled ? i.enabled : undefined;
    const rotate = i.rotateSecret === true;
    if (enabled === undefined && !rotate) throw new ToolError(typeof i.enabled === "boolean" ? `${h.name} is already ${h.enabled ? "on" : "off"}.` : "Say what to change: enabled, rotateSecret, or both.");
    const r = await call(env.api.webhooks.update(h.id, { ...(enabled === undefined ? {} : { enabled }), ...(rotate ? { rotateSecret: true } : {}) }));
    if (enabled !== undefined && !rotate) {
      env.compensate(`Webhook ${h.name}`, async () => {
        await call(env.api.webhooks.update(h.id, { enabled: !enabled }));
      });
    }
    const what = [enabled === undefined ? "" : enabled ? "switched on" : "switched off", rotate ? "new signing secret" : ""].filter(Boolean).join(", ");
    return {
      output: { id: h.id, enabled: r.webhook?.enabled ?? enabled ?? null, secretRotated: Boolean(rotate && r.signingSecret) },
      summary: `Updated webhook ${h.name} · ${what}`,
      secret: r.signingSecret ? { label: `New signing secret of ${h.name}`, value: r.signingSecret } : undefined,
    };
  },
};
