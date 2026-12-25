// Admin routes for the doors: the event catalogue, webhook subscriptions, the action manifest and the operator manifest, under /admin/v1/orgs/:orgId.
//   GET    /events/catalogue                 every topic with its payload's JSON Schema
//   GET    /webhooks, /webhooks/:id          Shopify's webhookSubscription objects
//   POST   /webhooks                         webhookSubscriptionCreate's arguments: { topic, webhookSubscription: { callbackUrl, format, includeFields, metafieldNamespaces } }
//   PATCH  /webhooks/:id                     webhookSubscriptionUpdate: { webhookSubscription: { callbackUrl, includeFields, metafieldNamespaces, filter, name } }
//   DELETE /webhooks/:id                     webhookSubscriptionDelete
//   GET    /webhooks/signing-secret          the secret that signs the deliveries of the subscriptions people made (owner only)
//   GET    /webhooks/:id/deliveries          status and delivery diagnostics
//   POST   /webhooks/:id/test                Send test notification: Shopify's sample payload for the topic, to the address
//   POST   /webhooks/:id/deliveries/:eventId/retry   queue one delivery again
//   GET    /manifest/actions, /manifest/operator
import type { LimiterFactory } from "../orders/rate-limit.ts";
import { sql } from "drizzle-orm";
import type { Context } from "hono";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { catalogueView } from "./catalogue.ts";
import { actionManifest, operatorManifest } from "./manifest.ts";
import { MAX_ATTEMPTS } from "./webhooks.ts";
import { Hono } from "hono";
import { hasBearer } from "../http/bearer.ts";
import type { Db } from "../db/client.ts";
import { shopCronDeadline } from "../ops/shop-schedule.ts";
import type { ShopCronBindings } from "../ops/shop-schedule.ts";
import { DEFAULT_REPLAY_LIMIT, DRAIN_BUDGET_MS, drainWebhooks, findVisibleSubscription, listDeadLetters, listSubscriptions, MAX_REPLAY_LIMIT, refuseDestinationChange, replayDeliveriesInput, signingSecret, subscriptionInput, subscriptionPatch, SubscriptionInvalid, subscriptionView } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

export function registerEventRoutes(app: Hono, kit: AdminKit, config: EventsConfig, limiter: LimiterFactory): void {
  const { org, write, read } = kit;

  const readDocument = (document: () => unknown) => {
    const handler = read(async () => document());
    return async (c: Context) => {
      const response = await handler(c);
      if (response.ok) c.set("engineDocumentResponse", response);
      return response;
    };
  };

  app.get(`${org}/events/catalogue`, readDocument(catalogueView));

  const owner = (c: Context) => {
    const { actor } = credentialOf(c);
    if (actor.kind !== "person" || actor.role !== "owner" || actor.id === "admin-token") throw new UserError(403, "Only an owner can read the webhook signing secret", { code: "ACCESS_DENIED" });
  };
  const subscription = async (orgId: string, c: Context) => {
    const row = await findVisibleSubscription(kit.db, orgId, c.req.param("webhookId")!);
    if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
    return row;
  };

  app.get(`${org}/webhooks/signing-secret`, read(async (_db, orgId, c) => {
    owner(c);
    if (!config.key) throw new UserError(409, "Webhook subscriptions are not configured on this server", { code: "NOT_CONFIGURED" });
    return { signingSecret: signingSecret(config.key, orgId) };
  }));
  app.get(`${org}/webhooks`, read(async (db, orgId, c) => ({ webhookSubscriptions: await listSubscriptions(db, orgId, mayReadPersonalData(credentialOf(c))) })));
  app.get(`${org}/webhooks/:webhookId`, read(async (db, orgId, c) => {
    const row = await findVisibleSubscription(db, orgId, c.req.param("webhookId")!);
    if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
    return { webhookSubscription: subscriptionView(row, mayReadPersonalData(credentialOf(c))) };
  }));
  app.get(`${org}/webhooks/:webhookId/deliveries`, read(async (db, orgId, c) => {
    const row = await subscription(orgId, c);
    const reveal = mayReadPersonalData(credentialOf(c));
    const { rows } = await db.execute<{ outbox_id: string; topic: string; attempts: number; delivered_at: Date | null; next_attempt_at: Date; last_error: string | null; created_at: Date; response_code: number | null; last_attempt_at: Date | null; suppressed_at: Date | null; dead_lettered_at: Date | null }>(sql`
      select d.outbox_id, o.topic, d.attempts, d.delivered_at, d.next_attempt_at, d.last_error, d.created_at, d.response_code, d.last_attempt_at, d.suppressed_at, d.dead_lettered_at
      from base.cm__webhook_deliveries d join base.cm__outbox o on o.org_id = d.org_id and o.id = d.outbox_id
      where d.org_id = ${orgId} and d.subscription_id = ${row.id} order by d.created_at desc, d.outbox_id limit 100`);
    const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
    return { deliveries: rows.map((r) => ({
      eventId: r.outbox_id, topic: r.topic, attempts: r.suppressed_at && !reveal ? 0 : r.attempts,
      status: r.suppressed_at ? (reveal ? "filtered" : "pending") : r.delivered_at ? "delivered" : r.last_error ? (r.attempts >= MAX_ATTEMPTS ? "failed" : "retrying") : "pending",
      responseCode: r.response_code, deliveredAt: iso(r.delivered_at), lastAttemptAt: iso(r.last_attempt_at), nextAttemptAt: iso(r.next_attempt_at), createdAt: iso(r.created_at), deadLetteredAt: iso(r.dead_lettered_at), lastError: reveal ? r.last_error : null,
    })) };
  }));
  app.get(`${org}/webhooks/:webhookId/dead-letters`, read(async (db, orgId, c) => {
    const row = await subscription(orgId, c);
    const rawSince = c.req.query("since");
    let since: Date | null = null;
    if (rawSince !== undefined && rawSince !== "") {
      if (Number.isNaN(Date.parse(rawSince))) throw new SubscriptionInvalid(400, [{ field: ["since"], message: "since must be an ISO 8601 date-time string", code: "INVALID" }]);
      since = new Date(rawSince);
    }
    const rawLimit = c.req.query("limit");
    let limit = DEFAULT_REPLAY_LIMIT;
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsed = Number(rawLimit);
      if (!/^\d+$/.test(rawLimit) || parsed < 1 || parsed > MAX_REPLAY_LIMIT) {
        throw new SubscriptionInvalid(400, [{ field: ["limit"], message: `limit must be a whole number from 1 to ${MAX_REPLAY_LIMIT}`, code: "INVALID" }]);
      }
      limit = parsed;
    }
    return listDeadLetters(db, orgId, row, { since, limit, reveal: mayReadPersonalData(credentialOf(c)) });
  }));

  app.post(`${org}/webhooks`, write("cm.webhook.subscribe", async (_o, body) => {
    subscriptionInput(body, config);
    return { body };
  }));
  app.patch(`${org}/webhooks/:webhookId`, write("cm.webhook.update", async (orgId, body, c) => {
    const row = await subscription(orgId, c);
    // The same reading the executor does, so a bad request is refused before governance sees it.
    const input = body.webhookSubscription;
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new SubscriptionInvalid(400, [{ field: ["webhookSubscription"], message: "webhookSubscription is required", code: "INVALID" }]);
    // Refused now, not held for an approval that would then change where a person's data goes (the action checks again when it runs). It reads what the caller sent, before the
    // request is checked, so the refusal for a reader who may not see the filter never names the fields that filter uses.
    const credential = credentialOf(c);
    refuseDestinationChange(row, input as Record<string, unknown>, mayReadPersonalData(credential));
    subscriptionPatch(row.topic, input as Record<string, unknown>, config, row, credential.actor.kind === "person" && mayReadPersonalData(credential));
    return { id: row.id, body };
  }));
  const tests = limiter({ name: "webhook-test", max: 5, windowMs: 10 * 60_000, maxKeys: 10_000 });
  app.post(`${org}/webhooks/:webhookId/test`, write("cm.webhook.send_test", async (orgId, _body, c) => {
    const { id } = await subscription(orgId, c);
    const wait = await tests.consume(orgId);
    if (wait) {
      c.header("Retry-After", String(wait));
      throw new UserError(429, "Too many webhook tests. Try again later.", { code: "THROTTLED" });
    }
    return { id };
  }));
  app.post(`${org}/webhooks/:webhookId/deliveries/replay`, write("cm.webhook.replay_deliveries", async (orgId, body, c) => {
    const row = await subscription(orgId, c);
    const parsed = replayDeliveriesInput(body);
    if (row.disabledAt !== null && !parsed.reenable) {
      throw new SubscriptionInvalid(409, [{ field: ["reenable"], message: "Webhook subscription is disabled; pass reenable: true to re-enable and replay its deliveries", code: "DISABLED" }]);
    }
    return { id: row.id, body };
  }));
  app.post(`${org}/webhooks/:webhookId/deliveries/:eventId/retry`, write("cm.webhook.retry_delivery", async (orgId, _body, c) => {
    const row = await subscription(orgId, c);
    if (row.disabledAt !== null) {
      throw new SubscriptionInvalid(409, [{ field: ["id"], message: "Webhook subscription is disabled; re-enable it via replay before retrying deliveries", code: "DISABLED" }]);
    }
    return { id: row.id, eventId: kit.id(c, "eventId") };
  }));
  app.delete(`${org}/webhooks/:webhookId`, write("cm.webhook.unsubscribe", async (orgId, _body, c) => {
    const row = await findVisibleSubscription(kit.db, orgId, c.req.param("webhookId")!);
    if (!row) throw new SubscriptionInvalid(404, [{ field: ["id"], message: "Webhook subscription does not exist", code: "NOT_FOUND" }]);
    return { id: row.id };
  }));

  app.get(`${org}/manifest/actions`, readDocument(actionManifest));
  app.get(`${org}/manifest/operator`, readDocument(() => operatorManifest(org.replace(":orgId", "{orgId}"))));
}

export const WEBHOOK_CRON_PATH = "/internal/webhooks/deliver";

/**
 * The cron route that fans the outbox out to subscriptions and sends what is due (the same bearer as the other cron routes). It claims batch after
 * batch until the queue is empty or a full request no longer fits before the shared deadline (DRAIN_BUDGET_MS when called directly).
 */
export function eventCronRoutes(db: Db, config: EventsConfig, cronSecret: string | undefined) {
  const app = new Hono<{ Bindings: ShopCronBindings }>();
  app.on(["GET", "POST"], WEBHOOK_CRON_PATH, async (c) => {
    if (!hasBearer(c.req.header("authorization"), cronSecret)) return c.json({ error: "unauthorized" }, 401);
    if (!config.key && !config.platformKey) return c.json({ error: "Set ARCHWAY_WEBHOOK_KEY" }, 503);
    const deadline = c.env?.[shopCronDeadline] ?? Date.now() + DRAIN_BUDGET_MS;
    return c.json(await drainWebhooks(db, config, { deadline, reserveRequestWindow: true }));
  });
  return app;
}
