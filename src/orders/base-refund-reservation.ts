import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { govRequests, orders, providerEvents, refunds } from "../db/schema.ts";
import { orderRefKeySql } from "./order-ref.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";

type Order = Pick<typeof orders.$inferSelect, "id" | "number" | "legacyId" | "orgId" | "currency" | "stripePaymentIntentId">;

/** Every live refund request of the order, whoever runs it. */
export function refundRequestsOn(order: Order) {
  return requestsFor(order, sql`true`);
}

function baseRefundFor(order: Order) {
  return requestsFor(order, sql`${govRequests.executor} = 'base'`);
}

function requestsFor(order: Order, executor: SQL) {
  // Keep the number and legacy ID namespaces distinct, as orderRefMatch does for padded numbers.
  const key = orderRefKeySql(sql`${govRequests.params} ->> 'idOrNumber'`);
  return and(eq(govRequests.orgId, order.orgId),
    sql`${govRequests.action} = 'cm.payment.refund' and ${executor}
      and ${govRequests.status} in ('pending', 'approved', 'outcome_unknown', 'closed', 'executed')`,
    inArray(key, [`u:${order.id}`, `n:${order.number}`, `l:${order.legacyId}`]));
}

/**
 * The tag (metadata.governance_request_id) of each processed Stripe event that reported the refund leg in the outer `cm__refunds` row, with
 * the leg's own id, amount and currency. Found by the leg through the indexes of db/0730 (a refund's own events by data.object.id; a
 * charge.refunded event by the payment intent the refund was made on), never by scanning the shop's refund history.
 */
function journalTags(order: Order) {
  const object = sql`${providerEvents.payload} #> '{data,object}'`;
  const reported = (attempts: SQL, found: SQL) => sql`select attempt.value #>> '{metadata,governance_request_id}' as tag
    from ${providerEvents} cross join lateral jsonb_array_elements(${attempts}) as attempt(value)
    where ${providerEvents.orgId} = ${order.orgId} and ${providerEvents.provider} = 'stripe'
      and ${providerEvents.processedAt} is not null and ${found}
      and attempt.value ->> 'id' = ${refunds.stripeRefundId}
      and attempt.value ->> 'amount' = ${refunds.amountMinor}::text
      and upper(coalesce(attempt.value ->> 'currency', ${object} ->> 'currency')) = ${order.currency}`;
  return sql`${reported(sql`jsonb_build_array(${object})`, sql`${providerEvents.type} in ('refund.updated', 'refund.failed', 'charge.refund.updated')
      and ${providerEvents.payload} #>> '{data,object,id}' = ${refunds.stripeRefundId}`)}
    union all ${reported(sql`${object} #> '{refunds,data}'`, sql`${providerEvents.type} = 'charge.refunded'
      and ${providerEvents.payload} #>> '{data,object,payment_intent}' = coalesce(${refunds.paymentIntent}, ${order.stripePaymentIntentId})`)}`;
}

/** Whether a processed Stripe event reported the refund leg in the outer `cm__refunds` row with a tag `tagMatches` accepts. */
export function stripeRefundJournalMatch(order: Order, tagMatches: (tag: SQL) => SQL) {
  return sql`exists (select 1 from (${journalTags(order)}) as reported where ${tagMatches(sql`reported.tag`)})`;
}

function onOrder(order: Order) {
  return and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id));
}

function taggedRefunds(db: Queryable, order: Order) {
  // Each leg's tags first, then the requests they name: the order's legs and its requests are never paired up one by one.
  const names = sql`reported.tag = ${govRequests.id}::text
    or (reported.tag = ${govRequests.baseRequestId} and not exists (
      select 1 from ${govRequests} other where other.org_id = ${govRequests.orgId}
      and other.base_request_id = ${govRequests.baseRequestId} and other.id <> ${govRequests.id}))`;
  return db.select({ refundId: refunds.id, requestId: sql<string>`(array_agg(distinct ${govRequests.id}))[1]`.as("base_request_id") })
    .from(refunds).crossJoinLateral(sql`(${journalTags(order)}) as reported`)
    .innerJoin(govRequests, and(baseRefundFor(order), sql`(${names})`))
    .where(and(onOrder(order), isNull(refunds.baseRefundRequestId)))
    .groupBy(refunds.id).having(sql`count(distinct ${govRequests.id}) = 1`).as("tagged_refunds");
}

export async function preserveBaseRefundLinks(tx: Tx, order: Order) {
  const links = taggedRefunds(tx, order);
  await tx.update(refunds).set({ baseRefundRequestId: sql`${links.requestId}` }).from(links)
    .where(and(onOrder(order), eq(refunds.id, links.refundId), isNull(refunds.baseRefundRequestId)));
}

/**
 * The legs that take their share out of a Base request's reservation. A pending or paid leg does. A failed leg moved no money: it keeps the share
 * reserved while Base may still try again, and releases it once Base has reported the request executed, as a rejected or failed request does.
 */
const legConsumes = (status: SQL, requestStatus: SQL) => sql`(${status} <> 'failed' or ${requestStatus} = 'executed')`;

export function bookedBaseRefundMinor(db: Queryable, order: Order, requestId: string | typeof govRequests.id) {
  const links = taggedRefunds(db, order);
  const requestStatus = sql`(select settled.status from ${govRequests} settled where settled.org_id = ${refunds.orgId} and settled.id = ${requestId})`;
  return db.select({ amount: sql<string>`coalesce(sum(${refunds.amountMinor}), 0)` }).from(refunds)
    .leftJoin(links, eq(links.refundId, refunds.id))
    .where(and(onOrder(order), legConsumes(sql`${refunds.status}`, requestStatus),
      or(eq(refunds.baseRefundRequestId, requestId), and(isNull(refunds.baseRefundRequestId), eq(links.requestId, requestId)))));
}

/** Each live Base refund request: where it was stored and where Base was asked for it among the order's money writes (a request with no
 * recorded ask, written before db/0732, was asked where it was stored), the return it names, the refund ledger rows Stripe reported for it, and what it still holds.
 * Which legs take their share out of the reservation: see legConsumes. */
export async function baseRefundReservations(db: Queryable, order: Order) {
  // Where the request was stored among the order's refunds and edits: its write_seq, taken under the order's lock (db/0731). A request from before
  // that file has none: its UUIDv7, made in the same place on the application clock, places it by time.
  const requests = await db.select({ id: govRequests.id, status: govRequests.status, seq: govRequests.writeSeq,
    at: sql`coalesce(uuid_extract_timestamp(${govRequests.id}), ${govRequests.createdAt})`.mapWith(govRequests.createdAt), returnId: sql<string | null>`${govRequests.params} ->> 'returnId'`,
    askedSeq: govRequests.askedSeq,
    amount: sql<string>`(${govRequests.params} ->> 'amountMinor')::bigint` }).from(govRequests).where(baseRefundFor(order));
  if (!requests.length) return [];
  const links = taggedRefunds(db, order);
  const legs = await db.select({ id: refunds.id, amount: refunds.amountMinor, status: refunds.status, requestId: sql<string | null>`coalesce(${refunds.baseRefundRequestId}, ${links.requestId})` })
    .from(refunds).leftJoin(links, eq(links.refundId, refunds.id)).where(onOrder(order));
  return requests.map((r) => {
    const mine = legs.filter((leg) => leg.requestId === r.id && (leg.status !== "failed" || r.status === "executed"));
    const booked = sumMinor(mine.map(leg => leg.amount));
    const held = subtractMinor(BigInt(r.amount), booked);
    return { id: r.id, seq: r.seq, at: r.at, askedSeq: r.askedSeq ?? r.seq, returnId: r.returnId, legs: mine.map((leg) => leg.id), held: held > 0n ? held : 0n };
  });
}

/**
 * What Base still holds on this order: each Base refund request's amount less the legs already booked into the refund ledger. The order's legs are
 * matched to their requests once, and each request's booked legs summed in one pass: a sum per request, each matching every leg again, was
 * estimated in the millions and switched on JIT for a read that takes a millisecond.
 */
function heldByBase(db: Queryable, order: Order, exceptRequestId?: string) {
  const requestMinor = sql`(${govRequests.params} ->> 'amountMinor')::bigint`;
  const links = taggedRefunds(db, order);
  const legs = db.select({ requestId: sql<string | null>`coalesce(${refunds.baseRefundRequestId}, ${links.requestId})`.as("request_id"), amount: refunds.amountMinor, status: refunds.status })
    .from(refunds).leftJoin(links, eq(links.refundId, refunds.id)).where(onOrder(order)).as("legs");
  const perRequest = db.select({ amount: sql<string>`${requestMinor}`.as("amount"),
    booked: sql<string>`coalesce(sum(${legs.amount}) filter (where ${legConsumes(sql`${legs.status}`, sql`${govRequests.status}`)}), 0)`.as("booked") })
    .from(govRequests).leftJoin(legs, sql`${legs.requestId} = ${govRequests.id}`)
    .where(and(baseRefundFor(order), exceptRequestId ? ne(govRequests.id, exceptRequestId) : undefined)).groupBy(govRequests.orgId, govRequests.id).as("per_request");
  return db.select({ amount: sql<string>`coalesce(sum(greatest(${perRequest.amount} - ${perRequest.booked}, 0)), 0)` }).from(perRequest);
}

/** The amount Base holds on the order (see heldByBase), for a caller that adds it to its own count of pending refunds. */
export async function baseRefundHeldMinor(db: Queryable, order: Order, exceptRequestId?: string) {
  const [row] = await heldByBase(db, order, exceptRequestId);
  return BigInt(row.amount);
}

/** The refund ledger accounts for booked legs. The reservation holds the rest of each Base request. */
export async function refundableOrderBalance(db: Queryable, order: Order) {
  const held = heldByBase(db, order);
  const pending = db.select({ amount: sql<string>`coalesce(sum(${refunds.amountMinor}), 0)` }).from(refunds)
    .where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), eq(refunds.status, "pending")));
  // Read all three amounts in the same snapshot as the webhook moves a reservation into the refund ledger.
  const [balance] = await db.select({
    left: sql<string>`${orders.capturedMinor} - ${orders.refundedMinor} - (${pending}) - (${held})`,
  }).from(orders).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
  return BigInt(balance.left);
}
