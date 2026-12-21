// A dispute is owned by the payment route and order. The order lock serializes the loss check and booking.
import { handoffDisputeToFraud } from "../fraud/service.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { disputes, orders, paymentTransactions } from "../db/schema.ts";
import { decimal } from "../format.ts";
import { withSegment } from "../orders/attention.ts";
import { type OrderRow, queueEvent } from "../orders/common.ts";
import { assertStripeRoute, type NormalizedPaymentEvent, routeColumns } from "../payments/events.ts";
import { orderOfPaymentIntent, routeMatches } from "../orders/payment-intents.ts";
import { logger } from "../ops/log.ts";
import type { EventCtx } from "./orders.ts";
import { paymentIntentOf } from "./orders.ts";

export type DisputeObject = {
  id: string; amount: number; currency: string; reason?: string | null; status: string; created?: number;
  payment_intent?: string | { id: string } | null; charge?: string | { id: string } | null;
  evidence_details?: { due_by?: number | null; submission_count?: number } | null;
};

const chargeIdOf = (d: DisputeObject) => (typeof d.charge === "string" ? d.charge : d.charge?.id) ?? null;

/** Find the placement or edit by payment intent. Only a dispute missing that identity can fall back to the charge. */
export async function disputedOrder(db: Db | Tx, orgId: string, d: DisputeObject) {
  const pi = paymentIntentOf(d.payment_intent);
  const charge = chargeIdOf(d);
  if (pi) return (await orderOfPaymentIntent(db, orgId, pi)) ?? null;
  if (!charge) return null;
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, orgId),
    or(eq(orders.providerChargeId, charge), and(sql`${orders.providerChargeId} is null`, eq(orders.stripeChargeId, charge))),
    or(eq(orders.paymentProvider, "stripe"), sql`${orders.paymentProvider} is null`)));
  return order ?? null;
}

const day = (d: Date) => d.toISOString().slice(0, 10);
/** The flag segment for one dispute. It never holds "; ", which separates the segments of attention_reason. */
const segment = (id: string, kind: string, amount: string, reason: string, status: string, outcome: string | null, due: Date | null) =>
  outcome === "lost" ? `Dispute ${id} lost: ${amount} was taken back by the bank, so book it and contact the shopper if needed`
    : outcome ? null
      : `Dispute ${id} (${kind === "inquiry" ? "inquiry" : "chargeback"} of ${amount}, ${reason}, ${status.replace(/_/g, " ")})${due ? `, respond by ${day(due)}` : ""}`;

export async function applyDispute(tx: Tx, ctx: EventCtx, type: string, d: DisputeObject): Promise<"applied" | "unchanged" | "unknown_order"> {
  const { orgId } = ctx;
  const found = await disputedOrder(tx, orgId, d);
  if (!found) return "unknown_order";
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, found.id))).for("update");
  await assertStripeRoute(tx, orgId, order, ctx.route);
  return applyLockedDispute(tx, ctx, order, {
    id: d.id, paymentId: paymentIntentOf(d.payment_intent) ?? null, chargeId: chargeIdOf(d),
    amount: BigInt(d.amount), currency: d.currency, reason: d.reason ?? "unspecified", status: d.status,
    closing: type === "charge.dispute.closed", due: d.evidence_details?.due_by ? new Date(d.evidence_details.due_by * 1000) : null,
    opened: new Date((d.created ?? Math.floor(ctx.now.getTime() / 1000)) * 1000),
  });
}

/**
 * A verified non-Stripe dispute fact (normalized: open, lost or won). The order is the one the route placed with this payment reference, locked
 * here; none yet is "unknown_order", so the receipt waits for its parent and retries.
 */
export async function applyProviderDispute(tx: Tx, event: Extract<NormalizedPaymentEvent, { kind: "dispute" }>, now: Date): Promise<"applied" | "unchanged" | "unknown_order"> {
  const { route, paymentId, eventId } = event;
  if (route.paymentProvider === "stripe") throw new Error("Unexpected dispute provider");
  const [order] = await tx.select().from(orders).where(and(
    eq(orders.orgId, route.orgId), eq(orders.paymentProvider, route.paymentProvider), eq(orders.providerAccountId, route.accountId),
    eq(orders.merchantAccountId, route.merchantAccountId), eq(orders.providerPaymentId, paymentId),
  )).for("update");
  if (!order) return "unknown_order";
  const eventCreatedAt = new Date(event.occurredAt);
  return applyLockedDispute(tx, { orgId: route.orgId, eventId, eventCreatedAt, now, route }, order, {
    id: event.id, paymentId, chargeId: null, amount: event.amount.minor, currency: event.amount.currency,
    reason: "unspecified", status: event.state, closing: event.state !== "open",
    due: event.dueAt ? new Date(event.dueAt) : null, opened: eventCreatedAt,
  });
}

/** One dispute's transition on an order this transaction holds locked. */
async function applyLockedDispute(tx: Tx, ctx: EventCtx, order: OrderRow, d: {
  id: string; paymentId: string | null; chargeId: string | null; amount: bigint; currency: string;
  reason: string; status: string; closing: boolean; due: Date | null; opened: Date;
}): Promise<"applied" | "unchanged"> {
  const { orgId } = ctx;
  const { closing, due, amount, reason, opened } = d;
  const provider = order.paymentProvider ?? "stripe";
  const stripe = provider === "stripe";
  const [existing] = await tx.select().from(disputes).where(and(eq(disputes.orgId, orgId),
    stripe ? and(or(eq(disputes.paymentProvider, "stripe"), sql`${disputes.paymentProvider} is null`),
      sql`coalesce(${disputes.providerDisputeId}, ${disputes.stripeDisputeId}) = ${d.id}`)
      : and(eq(disputes.paymentProvider, provider), eq(disputes.providerDisputeId, d.id),
        eq(disputes.providerAccountId, order.providerAccountId!), eq(disputes.merchantAccountId, order.merchantAccountId!)),
  )).for("update");
  if (existing && (existing.orderId !== order.id || !routeMatches(order, existing) ||
    (!stripe && existing.providerPaymentId !== d.paymentId))) throw new Error("Dispute owner mismatch");
  if (existing?.closedAt && !closing) return "unchanged";
  if (existing?.closedAt && ctx.eventCreatedAt && ctx.eventCreatedAt.getTime() < existing.closedAt.getTime()) return "unchanged";
  const closedAt = ctx.eventCreatedAt ?? ctx.now;
  const outcome = closing ? (d.status === "won" ? "won" : d.status === "lost" ? "lost" : "closed") : null;
  const kind = d.status.startsWith("warning_") ? "inquiry" : "chargeback";
  const changed = !existing || existing.status !== d.status || existing.closedAt === null !== !closing || (due?.getTime() ?? null) !== (existing.evidenceDueBy?.getTime() ?? null);
  if (existing && !changed) {
    // A later confirmation also supersedes corrections sent before it.
    if (existing.closedAt && ctx.eventCreatedAt && ctx.eventCreatedAt > existing.closedAt) {
      await tx.update(disputes).set({ closedAt }).where(and(eq(disputes.orgId, orgId), eq(disputes.id, existing.id)));
    }
    return "unchanged";
  }

  const chargeId = d.chargeId ?? existing?.providerChargeId ?? existing?.stripeChargeId ?? null;
  const paymentId = d.paymentId ?? existing?.providerPaymentId ?? existing?.paymentIntent ?? order.providerPaymentId ?? order.stripePaymentIntentId;
  // A non-Stripe dispute carries neutral identity only: its stripe_* columns stay null.
  const row = {
    ...routeColumns(order), providerDisputeId: d.id, providerChargeId: chargeId, providerPaymentId: paymentId, providerRawStatus: d.status,
    orgId, id: existing?.id ?? randomUUIDv7(), orderId: order.id,
    stripeDisputeId: stripe ? d.id : null, stripeChargeId: stripe ? chargeId : null, paymentIntent: stripe ? paymentId : null, kind, amountMinor: amount,
    currency: d.currency.toUpperCase(), reason, status: d.status, outcome, evidenceDueBy: due, openedAt: existing?.openedAt ?? opened, closedAt: closing ? closedAt : null, updatedAt: ctx.now,
  } as const;
  if (existing) await tx.update(disputes).set(row).where(and(eq(disputes.orgId, orgId), eq(disputes.id, existing.id)));
  else await tx.insert(disputes).values(row);
  if (!existing) await handoffDisputeToFraud(tx, order, { id: d.id, reason }, ctx.now);

  const [priorLoss] = closing ? await tx.select({ providerAccountId: paymentTransactions.providerAccountId, merchantAccountId: paymentTransactions.merchantAccountId }).from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
    eq(paymentTransactions.kind, "dispute"), eq(paymentTransactions.status, "succeeded"),
    eq(paymentTransactions.provider, provider),
    sql`coalesce(${paymentTransactions.providerObjectId}, ${paymentTransactions.stripeObjectId}) = ${d.id}`,
  )).limit(1) : [];
  if (!stripe && priorLoss && !routeMatches(order, { ...priorLoss, paymentProvider: provider })) throw new Error("Dispute loss route mismatch");
  if (outcome === "lost" && !priorLoss) {
    const insert = tx.insert(paymentTransactions).values({
      orgId, id: randomUUIDv7(), orderId: order.id, kind: "dispute", status: "succeeded", amountMinor: amount, currency: order.currency, providerCurrency: row.currency,
      providerAccountId: order.providerAccountId, merchantAccountId: order.merchantAccountId, providerObjectId: d.id, providerChargeId: chargeId,
      provider, providerPaymentId: stripe ? null : paymentId,
      stripeObjectId: stripe ? d.id : null, providerEventId: ctx.eventId, createdAt: ctx.now,
    });
    if (stripe) await insert.onConflictDoNothing();
    else await insert;
  }
  const flag = closing && outcome !== "lost" && (priorLoss || existing?.outcome === "lost")
    ? `Dispute ${d.id} outcome changed to ${outcome} after loss was booked: review and reverse prior dispute loss`
    : segment(d.id, kind, `${decimal(amount, order.currency)} ${row.currency}`, reason, d.status, outcome, due);
  const [flagged] = await tx.update(orders).set({
    attentionReason: withSegment(order.attentionReason, `Dispute ${d.id} `, flag),
    updatedAt: ctx.now, version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();

  // Shopify's dispute webhook fields. `id` is the provider's dispute id: Archway keeps no numeric one.
  await queueEvent(tx, orgId, existing ? "disputes/update" : "disputes/create", {
    id: d.id, order_id: Number(order.legacyId), order_number: order.number, type: kind, currency: row.currency, amount: decimal(amount, row.currency), reason,
    network_reason_code: null, status: d.status, evidence_due_by: due?.toISOString() ?? null, evidence_sent_on: existing?.evidenceSentOn?.toISOString() ?? null,
    finalized_on: row.closedAt?.toISOString() ?? null, initiated_at: row.openedAt.toISOString(),
  });
  logger.warn("dispute", { disputeId: d.id, orderNumber: flagged.number, type: kind, status: d.status, outcome, amountMinor: amount.toString() });
  return "applied";
}
