// refunds/create (src/orders/contracts/refunds-create.json). Shopify publishes it "whenever a new refund is created without errors on an order,
// independent from the movement of money": once per refund, when the refund is made, whatever its transactions' status. A refund made here is one
// governed request (its plan's request id is the refund's id), and may pay back several tenders: it is one event, whose transactions are every
// tender. A refund made in Stripe's dashboard, or imported, is one cm__refunds row. db/0715 keeps one row per refund id, so every path may call
// this and the first one wins.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { orders, outbox, paymentTransactions, refundPlans, refunds } from "../db/schema.ts";
import { buildRefundSnapshot } from "../events/archway-v1.ts";
import { lineStates } from "./state.ts";

type OrderRow = typeof orders.$inferSelect;
type RefundRow = typeof refunds.$inferSelect;

/** The cm__refunds rows one governed refund request made: its Stripe legs (the plan's allocation names every leg after the first) and its gift card credits. */
export async function requestRefundRows(tx: Tx, orgId: string, orderId: string, requestId: string): Promise<RefundRow[]> {
  const [plan] = await tx.select({ result: refundPlans.result }).from(refundPlans).where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.requestId, requestId)));
  const legs = ((plan?.result as { allocation?: { refundId?: string }[] } | undefined)?.allocation ?? []).flatMap((a) => (a.refundId ? [a.refundId] : []));
  const gifts = tx.select({ id: paymentTransactions.id }).from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, orderId), eq(paymentTransactions.providerEventId, requestId),
    eq(paymentTransactions.provider, "gift_card"), eq(paymentTransactions.kind, "refund"),
  ));
  return tx.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderId),
    or(inArray(refunds.id, [requestId, ...legs]), inArray(refunds.giftTransactionId, gifts)))).orderBy(asc(refunds.createdAt), asc(refunds.id));
}

/** The plan a Stripe leg row belongs to: the request id is the first leg's row id, and the allocation names the others. */
export async function requestOfRow(tx: Tx, orgId: string, rowId: string): Promise<string | undefined> {
  const [plan] = await tx.select({ requestId: refundPlans.requestId }).from(refundPlans).where(and(eq(refundPlans.orgId, orgId),
    or(eq(refundPlans.requestId, rowId), sql`${refundPlans.result} -> 'allocation' @> ${JSON.stringify([{ refundId: rowId }])}::jsonb`)));
  return plan?.requestId;
}

/**
 * Queues refunds/create for one refund unless it was queued already. `id` is the refund's: a governed request's id, or the cm__refunds row of a
 * refund made elsewhere; `rows` are its cm__refunds rows, and nothing is queued without one. The row is step 1's: it names the order (`id`, its
 * numeric id) and the refund (`refundId`), with the amounts the refund email and the server-side events read; the webhook body is rendered from the
 * records when it is sent (src/events/shopify/orders.ts).
 */
export async function queueRefundCreated(tx: Tx, order: OrderRow, refund: {
  id: string; rows: RefundRow[]; notify?: boolean; amountMinor?: bigint; imported?: boolean;
}): Promise<void> {
  const rows = refund.rows;
  if (!rows.length) return;
  const [{ total }] = await tx.select({ total: sql<string>`coalesce(sum(${refunds.amountMinor}), 0)` }).from(refunds)
    .where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), ne(refunds.status, "failed")));
  const stripe = rows.filter((r) => !r.giftTransactionId && r.stripeRefundId);
  const amountMinor = refund.amountMinor ?? rows.reduce((s, r) => s + r.amountMinor, 0n);
  const payload = {
    id: order.legacyId.toString(), number: order.number, currency: order.currency,
    amountMinor: amountMinor.toString(), refundedMinor: String(total),
    refundId: refund.id,
    // A refund paid back through one Stripe refund names it, as step 1's rows do (the server-side events key a refund by it).
    ...(stripe.length === 1 && rows.length === 1 ? { stripeRefundId: stripe[0].stripeRefundId } : {}),
    ...(refund.notify === false ? { notify: false } : {}),
    ...(refund.imported ? { imported: true } : {}),
  };
  const states = await lineStates(tx, order.orgId, order.id);
  const snapshot = await buildRefundSnapshot(tx, order, refund.id, rows, amountMinor, states);
  await tx.insert(outbox).values({ orgId: order.orgId, id: randomUUIDv7(), topic: "refunds/create", payload, snapshot }).onConflictDoNothing();
}

/** Queues refunds/create for a governed refund request, from the rows it has made so far. */
export async function queueRequestRefundCreated(tx: Tx, order: OrderRow, requestId: string, notify?: boolean): Promise<void> {
  const [freshOrder] = await tx.select().from(orders).where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
  const current = freshOrder ?? order;
  await queueRefundCreated(tx, current, { id: requestId, rows: await requestRefundRows(tx, current.orgId, current.id, requestId), notify });
}
