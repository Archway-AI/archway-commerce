// Feeds the server-side events port from the outbox. Local purchase recording stamps only cm__outbox.server_purchase_recorded_at
// (never touching delivered_at, attempts, or payload, which storefront/email delivery owns); external provider deliveries are tracked
// in cm__server_event_deliveries, one row per outbox row and provider, so a rerun sends nothing twice and a failure is retried a few times.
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
const LOCAL_PURCHASE_LIMIT = 1000;
const MAX_PG_BIGINT = 9223372036854775807n;

type Row = { orgId: string; id: string; topic: string; payload: Record<string, unknown>; createdAt: Date };
type PendingOutboxRow = { org_id: string; id: string; topic: string; payload: Record<string, unknown>; created_at: Date };
const str = (v: unknown) => (v === undefined || v === null ? undefined : String(v));
const num = (v: unknown) => (v === undefined || v === null || Number.isNaN(Number(v)) ? undefined : Number(v));

function parsePgBigInt(orderId: string | undefined): string | null {
  if (!orderId || !/^\d{1,19}$/.test(orderId)) return null;
  const legacyId = BigInt(orderId);
  return legacyId <= MAX_PG_BIGINT ? orderId : null;
}

function serverSessionHash(orgId: string, checkoutId: string): string {
  return `srv:${createHash("sha256").update(`${orgId}:${checkoutId}`).digest("hex").slice(0, 32)}`;
}

function parseEvent(row: Row): ServerEvent | null {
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

/** The event an outbox row stands for, or null when it is not one. */
export async function eventOf(_db: Db, row: Row): Promise<ServerEvent | null> {
  return parseEvent(row);
}

export type DispatchResult = { examined: number; sent: number; skipped: number; failed: number };

/** A failed send waits before the next try: 1, 2, 4 and 8 minutes after tries 1 to 4, so five tries take about 15 minutes, not five runs of the scheduler. */
export const retryWaitSeconds = (attempts: number) => 60 * 2 ** Math.max(0, attempts - 1);

/** Bound to `opts.orgId` when it names one shop (org-scope.ts boundTo). */
export function dispatchServerEvents(db: Db, adapters: ServerEventsAdapter[], opts: { orgId?: string; limit?: number; now?: Date; deadline?: number } = {}): Promise<DispatchResult> {
  return boundTo(opts.orgId, () => dispatchServerEventsOnce(db, adapters, opts));
}

/**
 * Records pending local purchases in batches using the partial indexes on
 * cm__outbox (db/0880), avoiding full scans of cm__outbox and cm__events.
 * Every examined row is stamped with server_purchase_recorded_at so it leaves
 * the pending index on the same pass, including redacted or pre-0879 already-recorded rows.
 */
async function dispatchLocalPurchases(db: Db, opts: { orgId?: string; limit?: number }, deadline: number): Promise<void> {
  let remaining = opts.limit ?? LOCAL_PURCHASE_LIMIT;
  while (remaining > 0 && Date.now() < deadline) {
    const fetchLimit = remaining;
    const { rows } = await db.execute<PendingOutboxRow>(sql`
      select o.org_id, o.id, o.topic, o.payload, o.created_at
      from ${outbox} o
      where ${opts.orgId ? sql`o.org_id = ${opts.orgId} and` : sql``}
        o.topic = 'orders/paid'
        and o.server_purchase_recorded_at is null
        and coalesce(o.payload ->> 'imported', '') <> 'true'
        and o.created_at > now() - make_interval(days => ${MAX_AGE_DAYS})
      order by o.created_at, o.id
      limit ${fetchLimit}`);
    if (rows.length === 0) break;

    const candidates: { row: Row; event: ServerEvent; legacyId: string | null }[] = [];
    const orderOrgIds: string[] = [];
    const orderLegacyIds: string[] = [];
    const seenOrders = new Set<string>();

    for (const r of rows) {
      const row: Row = { orgId: r.org_id, id: r.id, topic: r.topic, payload: r.payload, createdAt: new Date(r.created_at) };
      const event = parseEvent(row);
      if (!event) continue;
      const legacyId = parsePgBigInt(event.orderId);
      candidates.push({ row, event, legacyId });
      if (legacyId !== null) {
        const key = `${row.orgId}\0${legacyId}`;
        if (!seenOrders.has(key)) {
          seenOrders.add(key);
          orderOrgIds.push(row.orgId);
          orderLegacyIds.push(legacyId);
        }
      }
    }

    const orderMeta = new Map<string, { checkoutId: string | null; agentSource: string | null; redacted: boolean }>();
    if (orderOrgIds.length > 0) {
      const { rows: metaRows } = await db.execute<{
        org_id: string; legacy_id: string; checkout_id: string | null; agent_source: string | null; redacted: boolean;
      }>(sql`
        with req(org_id, legacy_id) as (
          select u.org_id, u.legacy_id
          from unnest(${sql.param(orderOrgIds)}::uuid[], ${sql.param(orderLegacyIds)}::bigint[]) as u(org_id, legacy_id)
        )
        select ord.org_id, ord.legacy_id::text as legacy_id,
               ord.checkout_id, chk.agent_source,
               (cu.redacted_at is not null) as redacted
        from req r
        join ${orders} ord on ord.org_id = r.org_id and ord.legacy_id = r.legacy_id
        left join ${customers} cu on cu.org_id = ord.org_id and cu.id = ord.customer_id
        left join ${checkouts} chk on chk.org_id = ord.org_id and chk.id = ord.checkout_id`);
      for (const m of metaRows) {
        orderMeta.set(`${m.org_id}\0${m.legacy_id}`, {
          checkoutId: m.checkout_id,
          agentSource: m.agent_source,
          redacted: Boolean(m.redacted),
        });
      }
    }

    const eligible = candidates.filter((item) => {
      if (item.legacyId === null) return true;
      return !orderMeta.get(`${item.row.orgId}\0${item.legacyId}`)?.redacted;
    });

    const browserByEvent = new Map<string, { clientId: string | null; sessionId: string | null }>();
    const existingServer = new Set<string>();
    if (eligible.length > 0) {
      const evOrgIds: string[] = [];
      const evIds: string[] = [];
      const seenEv = new Set<string>();
      for (const item of eligible) {
        const key = `${item.row.orgId}\0${item.event.eventId}`;
        if (seenEv.has(key)) continue;
        seenEv.add(key);
        evOrgIds.push(item.row.orgId);
        evIds.push(item.event.eventId);
      }
      const { rows: evRows } = await db.execute<{
        org_id: string; event_id: string; source: string; client_id: string | null; session_id: string | null;
      }>(sql`
        with req(org_id, event_id) as (
          select u.org_id, u.event_id
          from unnest(${sql.param(evOrgIds)}::uuid[], ${sql.param(evIds)}::text[]) as u(org_id, event_id)
        )
        select e.org_id, e.event_id, e.source, e.client_id, e.session_id
        from req r
        join ${events} e on e.org_id = r.org_id and e.event_id = r.event_id and e.source in ('browser', 'server')`);
      for (const e of evRows) {
        const key = `${e.org_id}\0${e.event_id}`;
        if (e.source === "server") existingServer.add(key);
        else if (e.source === "browser") browserByEvent.set(key, { clientId: e.client_id, sessionId: e.session_id });
      }
    }

    const insOrgIds: string[] = [];
    const insIds: string[] = [];
    const insEventIds: string[] = [];
    const insNames: string[] = [];
    const insClientIds: (string | null)[] = [];
    const insSessionIds: (string | null)[] = [];
    const insOccurredAt: string[] = [];
    const insData: string[] = [];
    const queued = new Set<string>();

    for (const item of eligible) {
      const key = `${item.row.orgId}\0${item.event.eventId}`;
      if (existingServer.has(key) || queued.has(key)) continue;
      queued.add(key);
      const browser = browserByEvent.get(key);
      const meta = item.legacyId !== null ? orderMeta.get(`${item.row.orgId}\0${item.legacyId}`) : undefined;
      const sessionId = browser?.sessionId || (meta?.checkoutId && !meta.agentSource ? serverSessionHash(item.row.orgId, meta.checkoutId) : null);
      insOrgIds.push(item.row.orgId);
      insIds.push(randomUUIDv7());
      insEventIds.push(item.event.eventId);
      insNames.push(item.event.name);
      insClientIds.push(browser?.clientId ?? null);
      insSessionIds.push(sessionId);
      insOccurredAt.push(item.event.occurredAt.toISOString());
      insData.push(JSON.stringify({
        orderId: item.event.orderId,
        orderNumber: item.event.orderNumber ?? null,
        currency: item.event.currency ?? null,
        amountMinor: item.event.amountMinor ?? null,
      }));
    }

    let newlyRecorded = 0;
    if (insIds.length > 0) {
      const inserted = await db.execute<{ id: string }>(sql`
        insert into ${events} (org_id, id, event_id, name, source, client_id, session_id, occurred_at, data)
        select u.org_id, u.id, u.event_id, u.name, 'server', u.client_id, u.session_id, u.occurred_at, u.data
        from unnest(
          ${sql.param(insOrgIds)}::uuid[],
          ${sql.param(insIds)}::uuid[],
          ${sql.param(insEventIds)}::text[],
          ${sql.param(insNames)}::text[],
          ${sql.param(insClientIds)}::text[],
          ${sql.param(insSessionIds)}::text[],
          ${sql.param(insOccurredAt)}::timestamptz[],
          ${sql.param(insData)}::jsonb[]
        ) as u(org_id, id, event_id, name, client_id, session_id, occurred_at, data)
        on conflict do nothing
        returning id`);
      newlyRecorded = inserted.rows.length;
    }

    const toStamp = rows.map((r) => ({ orgId: r.org_id, id: r.id }))
      .sort((a, b) => (a.orgId < b.orgId ? -1 : a.orgId > b.orgId ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const stamped = await db.execute<{ id: string }>(sql`
      update ${outbox} o
         set server_purchase_recorded_at = now()
        from unnest(${sql.param(toStamp.map((r) => r.orgId))}::uuid[], ${sql.param(toStamp.map((r) => r.id))}::uuid[]) as u(org_id, id)
       where o.org_id = u.org_id
         and o.id = u.id
         and o.server_purchase_recorded_at is null
      returning o.id`);

    remaining -= newlyRecorded;
    if (rows.length < fetchLimit || stamped.rows.length === 0) break;
  }
}

async function dispatchServerEventsOnce(db: Db, adapters: ServerEventsAdapter[], opts: { orgId?: string; limit?: number; now?: Date; deadline?: number }): Promise<DispatchResult> {
  const dueAt = dbNow(opts.now);
  const deadline = opts.deadline ?? Infinity;
  const result: DispatchResult = { examined: 0, sent: 0, skipped: 0, failed: 0 };
  if (Date.now() < deadline) {
    // The first pass records purchases locally. Even a purchase with no checkout session has a unique server event,
    // so it leaves the queue without consuming a provider delivery or contributing to the adapter counters.
    await dispatchLocalPurchases(db, opts, deadline);
  }
  const topics = sql.join(SERVER_EVENT_TOPICS.map((t) => sql`${t}`), sql`, `);
  for (const adapter of adapters) {
    if (Date.now() >= deadline) break;
    const pending = sql`o.topic in (${topics})
      and not exists (select 1 from ${serverEventDeliveries} d where d.org_id = o.org_id and d.outbox_id = o.id and d.provider = ${adapter.provider}
                      and (d.status in ('sent', 'skipped') or d.attempts >= ${MAX_ATTEMPTS}
                           or (d.status = 'failed' and d.updated_at > ${dueAt} - 60 * power(2, d.attempts - 1) * interval '1 second')))`;
    const { rows } = await db.execute<PendingOutboxRow>(sql`
      select o.org_id, o.id, o.topic, o.payload, o.created_at from ${outbox} o
      where ${opts.orgId ? sql`o.org_id = ${opts.orgId} and` : sql``} ${pending}
        and o.created_at > now() - make_interval(days => ${MAX_AGE_DAYS})
        and o.payload ->> 'imported' is distinct from 'true'
        -- An erased customer's orders report nothing more: the paid, refund and fulfilment rows of those orders are not sent.
        and not exists (select 1 from ${orders} ord join ${customers} cu on cu.org_id = ord.org_id and cu.id = ord.customer_id
                        where ord.org_id = o.org_id and cu.redacted_at is not null
                          and ord.legacy_id = case
                            when pg_input_is_valid(case when o.topic = 'fulfillments/create' then o.payload ->> 'order_id' else o.payload ->> 'id' end, 'bigint')
                            then (case when o.topic = 'fulfillments/create' then o.payload ->> 'order_id' else o.payload ->> 'id' end)::bigint
                          end)
      order by o.created_at, o.id limit ${opts.limit ?? 100}`);
    for (const r of rows) {
      if (Date.now() >= deadline) return result;
      result.examined++;
      const row: Row = { orgId: r.org_id, id: r.id, topic: r.topic, payload: r.payload, createdAt: new Date(r.created_at) };
      const event = parseEvent(row);
      if (!event) continue;
      // The browser's own report of the same fact tells us who the visitor was, and with marketing consent how the platform can match them
      // (src/checkout/collect.ts keeps context.match on the purchase event only).
      const [browser] = await db.select({ clientId: events.clientId, sessionId: events.sessionId, context: events.context }).from(events).where(and(eq(events.orgId, row.orgId), eq(events.source, "browser"), eq(events.eventId, event.eventId)));
      if (browser?.clientId) event.clientId = browser.clientId;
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
  const parsed = parsePgBigInt(orderId);
  if (parsed === null) return null;
  const [found] = await db.select({ checkoutId: orders.checkoutId, agentSource: checkouts.agentSource }).from(orders)
    .leftJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .where(and(eq(orders.orgId, orgId), eq(orders.legacyId, BigInt(parsed)))).limit(1);
  if (!found?.checkoutId || found.agentSource) return null;
  return serverSessionHash(orgId, found.checkoutId);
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
