// Feeds the server-side events port from the outbox. Reads cm__outbox, never changes it (the storefront delivery owns delivered_at); what it has
// done is in cm__server_event_deliveries, one row per outbox row and provider, so a rerun sends nothing twice and a failure is retried a few times.
//
//   orders/paid        a purchase. Queued once, in the transaction that makes an order paid (checkout, a delayed payment, a draft order's link,
//                      a renewal's invoice), so an order that is paid later is reported later, and never twice. `orders/create` is not read: it is
//                      queued before the order is paid, and imported orders queue it too.
//   refunds/create     a refund.
//   fulfillments/create  a fulfillment (src/fulfillment/service.ts writes it: Shopify's fulfilment payload, with the order as order_id and order_number).
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { boundTo } from "../db/org-scope.ts";
import { dbNow } from "../db/clock.ts";
import { checkouts, customers, events, orders, outbox, serverEventDeliveries } from "../db/schema.ts";
import { fulfillmentEventId, purchaseEventId, refundEventId } from "../../packages/pixel/src/ids.ts";
import { logger } from "../ops/log.ts";
import { hashEmail } from "./port.ts";
import type { MatchSignals, ServerEvent, ServerEventsAdapter } from "./port.ts";

export const SERVER_EVENT_TOPICS = ["orders/paid", "refunds/create", "fulfillments/create"] as const;
const MAX_ATTEMPTS = 5;
const MAX_AGE_DAYS = 7;

type Row = { orgId: string; id: string; topic: string; payload: Record<string, unknown>; createdAt: Date };
const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
const num = (v: unknown) => (v === undefined || v === null || Number.isNaN(Number(v)) ? undefined : Number(v));

/** The event an outbox row stands for, or null when it is not one. */
export async function eventOf(db: Db, row: Row): Promise<ServerEvent | null> {
  const p = row.payload;
  const base = { occurredAt: row.createdAt, currency: str(p.currency), orderNumber: str(p.number ?? p.order_number) };
  if (row.topic === "orders/paid") {
    const orderId = str(p.id);
    if (!orderId) return null;
    return { ...base, eventId: purchaseEventId(orderId), name: "purchase", orderId, amountMinor: num(p.totalMinor), emailHash: hashEmail(str(p.email)) };
  }
  if (row.topic === "refunds/create") {
    const orderId = str(p.id);
    const refundId = str(p.stripeRefundId) ?? row.id;
    if (!orderId) return null;
    return { ...base, eventId: refundEventId(orderId, refundId), name: "refund", orderId, amountMinor: num(p.amountMinor) };
  }
  if (row.topic === "fulfillments/create") {
    const id = str(p.id);
    if (!id) return null;
    return { ...base, orderNumber: str(p.order_number) ?? base.orderNumber, eventId: fulfillmentEventId(id), name: "fulfillment", orderId: str(p.order_id) ?? id, trackingNumber: str(p.tracking_number) };
  }
  return null;
}

export type DispatchResult = { examined: number; sent: number; skipped: number; failed: number };

/** A failed send waits before the next try: 1, 2, 4 and 8 minutes after tries 1 to 4, so five tries take about 15 minutes, not five runs of the scheduler. */
export const retryWaitSeconds = (attempts: number) => 60 * 2 ** Math.max(0, attempts - 1);

/** Bound to `opts.orgId` when it names one shop (org-scope.ts boundTo). */
export function dispatchServerEvents(db: Db, adapters: ServerEventsAdapter[], opts: { orgId?: string; limit?: number; now?: Date; deadline?: number } = {}): Promise<DispatchResult> {
  return boundTo(opts.orgId, () => dispatchServerEventsOnce(db, adapters, opts));
}

async function dispatchServerEventsOnce(db: Db, adapters: ServerEventsAdapter[], opts: { orgId?: string; limit?: number; now?: Date; deadline?: number }): Promise<DispatchResult> {
  const dueAt = dbNow(opts.now);
  const deadline = opts.deadline ?? Infinity;
  const result: DispatchResult = { examined: 0, sent: 0, skipped: 0, failed: 0 };
  const topics = sql.join(SERVER_EVENT_TOPICS.map((t) => sql`${t}`), sql`, `);
  // The first pass records purchases locally. Even a purchase with no checkout session has a unique server event,
  // so it leaves the queue without consuming a provider delivery or contributing to the adapter counters.
  for (const adapter of [null, ...adapters]) {
    if (Date.now() >= deadline) break;
    const pending = adapter
      ? sql`o.topic in (${topics})
        and not exists (select 1 from ${serverEventDeliveries} d where d.org_id = o.org_id and d.outbox_id = o.id and d.provider = ${adapter.provider}
                        and (d.status in ('sent', 'skipped') or d.attempts >= ${MAX_ATTEMPTS}
                             or (d.status = 'failed' and d.updated_at > ${dueAt} - 60 * power(2, d.attempts - 1) * interval '1 second')))`
      : sql`o.topic = 'orders/paid' and o.payload ->> 'id' <> ''
        and not exists (select 1 from ${events} e where e.org_id = o.org_id and e.source = 'server'
                        and e.event_id = 'purchase_' || (o.payload ->> 'id'))`;
    const { rows } = await db.execute<{ org_id: string; id: string; topic: string; payload: Record<string, unknown>; created_at: Date }>(sql`
      select o.org_id, o.id, o.topic, o.payload, o.created_at from ${outbox} o
      where ${opts.orgId ? sql`o.org_id = ${opts.orgId} and` : sql``} ${pending}
        and o.created_at > now() - make_interval(days => ${MAX_AGE_DAYS})
        and o.payload ->> 'imported' is distinct from 'true'
        -- An erased customer's orders report nothing more: the paid, refund and fulfilment rows of those orders are not sent.
        and not exists (select 1 from ${orders} ord join ${customers} cu on cu.org_id = ord.org_id and cu.id = ord.customer_id
                        where ord.org_id = o.org_id and cu.redacted_at is not null
                          and ord.legacy_id::text = case when o.topic = 'fulfillments/create' then o.payload ->> 'order_id' else o.payload ->> 'id' end)
      order by o.created_at, o.id limit ${opts.limit ?? 100}`);
    for (const r of rows) {
      if (Date.now() >= deadline) return result;
      if (adapter) result.examined++;
      const row: Row = { orgId: r.org_id, id: r.id, topic: r.topic, payload: r.payload, createdAt: new Date(r.created_at) };
      const event = await eventOf(db, row);
      if (!event) continue;
      // The browser's own report of the same fact tells us who the visitor was, and with marketing consent how the platform can match them
      // (src/checkout/collect.ts keeps context.match on the purchase event only).
      const [browser] = await db.select({ clientId: events.clientId, sessionId: events.sessionId, context: events.context }).from(events).where(and(eq(events.orgId, row.orgId), eq(events.source, "browser"), eq(events.eventId, event.eventId)));
      if (browser?.clientId) event.clientId = browser.clientId;
      if (!adapter) {
        const sessionId = browser?.sessionId || await serverSessionOf(db, row.orgId, event.orderId);
        await recordServerEvent(db, row.orgId, event, sessionId);
        continue;
      }
      const match = matchOf(browser?.context);
      if (match) event.match = match;
      if (event.name !== "purchase") await recordServerEvent(db, row.orgId, event);
      const outcome = await adapter.send(event);
      const status = outcome === "skipped" ? "skipped" : outcome.ok ? "sent" : "failed";
      const error = typeof outcome === "object" && !outcome.ok ? outcome.error : null;
      const retryable = typeof outcome === "object" && !outcome.ok ? outcome.retryable : true;
      await db.insert(serverEventDeliveries).values({ orgId: row.orgId, outboxId: row.id, provider: adapter.provider, eventId: event.eventId, status, lastError: error, attempts: retryable ? 1 : MAX_ATTEMPTS })
        .onConflictDoUpdate({
          target: [serverEventDeliveries.orgId, serverEventDeliveries.outboxId, serverEventDeliveries.provider],
          // A refusal that retrying cannot fix uses up its attempts at once.
          set: { status, lastError: error, attempts: retryable ? sql`${serverEventDeliveries.attempts} + 1` : MAX_ATTEMPTS, updatedAt: sql`now()` },
        });
      if (status === "sent") result.sent++; else if (status === "skipped") result.skipped++;
      else { result.failed++; logger.warn("serverevents.failed", { orgId: row.orgId, provider: adapter.provider, topic: row.topic, error }); }
    }
  }
  return result;
}

/** The match signals a browser event holds, as strings only, or undefined. */
function matchOf(context: unknown): MatchSignals | undefined {
  const raw = (context as { match?: unknown } | null | undefined)?.match;
  if (!raw || typeof raw !== "object") return undefined;
  const out: MatchSignals = {};
  for (const key of ["fbp", "fbc", "gclid", "userAgent", "ipAddress"] as const) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === "string" && value) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The session a purchase the browser never reported stands for (the pixel was blocked or not installed), so the sessions reports count it
 * (collect/bot-sql.ts sessionEventSql): `srv:` and a hash of the shop and the checkout, never a person's details. Null for an order that no
 * shopper's online checkout made (a draft order's link, a renewal, an import, an agent's checkout): that is no storefront visit.
 */
export async function serverSessionOf(db: Db, orgId: string, orderId: string | undefined): Promise<string | null> {
  if (!orderId || !/^\d{1,19}$/.test(orderId)) return null;
  const [found] = await db.select({ checkoutId: orders.checkoutId, agentSource: checkouts.agentSource }).from(orders)
    .leftJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .where(and(eq(orders.orgId, orgId), eq(orders.legacyId, BigInt(orderId)))).limit(1);
  if (!found?.checkoutId || found.agentSource) return null;
  return `srv:${createHash("sha256").update(`${orgId}:${found.checkoutId}`).digest("hex").slice(0, 32)}`;
}

/**
 * The server's report of the fact goes in the event table too (source "server"), once however many providers are told. A purchase carries a
 * session id (the browser's own, or serverSessionOf's); the customer's erasure deletes the row with the order's other events (customer/privacy.ts).
 */
async function recordServerEvent(db: Db, orgId: string, e: ServerEvent, sessionId: string | null = null) {
  await db.insert(events).values({
    orgId, id: randomUUIDv7(), eventId: e.eventId, name: e.name, source: "server", clientId: e.clientId ?? null, sessionId, occurredAt: e.occurredAt,
    data: { orderId: e.orderId, orderNumber: e.orderNumber ?? null, currency: e.currency ?? null, amountMinor: e.amountMinor ?? null },
  }).onConflictDoNothing();
}
