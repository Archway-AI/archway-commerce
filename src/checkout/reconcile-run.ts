// One reconcile pass for one shop: lists Stripe's sessions and charges of a window, reads the shop's orders of the same window, and compares them
// (src/checkout/reconcile.ts is the pure comparison). scripts/reconcile-stripe.ts prints the result and /internal/cron/reconcile-stripe keeps it.
// Only sessions and charges whose metadata names the org are compared, and of those only the ones tagged for the environment (src/checkout/environment.ts).
import type Stripe from "stripe";
import { and, eq, gte, inArray, like, lte, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { checkouts, disputes, orderEdits, orders, paymentTransactions, refunds } from "../db/schema.ts";
import { taggedFor } from "./environment.ts";
import { sumMinor } from "../money/money.ts";
import { chargeIsOurs } from "./orders.ts";
import { reconcile } from "./reconcile.ts";
import type { Difference, OrderRecord, StripeChargeRecord, StripeDisputeRecord, StripeInvoiceRecord, StripeRefundRecord, StripeSessionRecord } from "./reconcile.ts";
import { STRIPE_CLIENT_CALL } from "./stripe.ts";
import type { StripePort } from "./stripe.ts";

/** A session lives at most 24 hours before it can be paid, so it can predate the order that it produced by that much. */
const LOOKBACK_SECONDS = 24 * 3600;

export type ReconcileWindow = {
  orgId: string;
  /** Unix seconds. */
  since: number;
  until: number;
  /** The environment tag whose objects are compared; `allEnvs` compares everything, tagged or not. */
  env: string;
  host?: string;
  allEnvs?: boolean;
};

export type ReconcileResult = { differences: Difference[]; sessions: number; charges: number; orders: number; otherEnv: number };

export async function reconcileWindow(db: Db, stripe: StripePort, w: ReconcileWindow): Promise<ReconcileResult> {
  const { orgId, since, until } = w;
  const ours = (metadata: Record<string, string> | null | undefined) => w.allEnvs === true || taggedFor(metadata, w.env, w.host);
  const sessions: StripeSessionRecord[] = [];
  let otherEnv = 0;
  for await (const s of stripe.listSessions({ created: { gte: since - LOOKBACK_SECONDS, lte: until }, limit: 100 }, STRIPE_CLIENT_CALL)) {
    if (s.metadata?.org_id !== orgId) continue;
    if (!ours(s.metadata)) { otherEnv++; continue; }
    // `inWindow` lets the comparison skip a session or charge that only appears in the look-back and has no order here yet (REV-12).
    sessions.push({ id: s.id, inWindow: s.created >= since, status: s.status, paymentStatus: s.payment_status, amountTotal: s.amount_total ?? 0, currency: s.currency ?? "", paymentIntent: typeof s.payment_intent === "string" ? s.payment_intent : null, orderEditId: s.metadata?.order_edit_id ?? null });
  }
  // A charge of a subscription's invoice carries no org metadata (the shop identity is on the subscription), so it is this org's when its payment
  // intent is one of this org's orders (its own, or an edit's); a charge that names another org is never ours (REV-01).
  const intentOf = (c: { payment_intent?: string | { id: string } | null }) => (typeof c.payment_intent === "string" ? c.payment_intent : (c.payment_intent?.id ?? null));
  const listed: Stripe.Charge[] = [];
  const untagged: Stripe.Charge[] = [];
  for await (const c of stripe.listCharges({ created: { gte: since - LOOKBACK_SECONDS, lte: until }, limit: 100 }, STRIPE_CLIENT_CALL)) {
    if (c.status !== "succeeded") continue;
    if (!c.metadata?.org_id) { untagged.push(c); continue; }
    if (c.metadata.org_id !== orgId) continue;
    if (!ours(c.metadata)) { otherEnv++; continue; }
    listed.push(c);
  }
  // chargeIsOurs: the order's own payment intent, or one an order edit's payment link collected with.
  for (const c of untagged) if (await chargeIsOurs(db, orgId, c)) listed.push(c);
  const charges: StripeChargeRecord[] = [];
  for (const c of listed) {
    // Every charge is compared refund by refund: a pending or failed refund is not money returned, and Stripe's running total does not say which it is.
    const list: StripeRefundRecord[] = [];
    for await (const r of stripe.listRefunds({ charge: c.id, limit: 100 }, STRIPE_CLIENT_CALL)) list.push({ id: r.id, amount: r.amount, status: r.status });
    charges.push({ id: c.id, inWindow: c.created >= since, paymentIntent: intentOf(c), amount: c.amount, amountCaptured: c.amount_captured, amountRefunded: c.amount_refunded, currency: c.currency, refunds: list });
  }
  // Disputes of the window's charges, by the charge's payment intent.
  const intents = new Map(charges.flatMap((c) => (c.paymentIntent ? [[c.id, c.paymentIntent] as const] : [])));
  const stripeDisputes: StripeDisputeRecord[] = [];
  for await (const d of stripe.listDisputes({ created: { gte: since - LOOKBACK_SECONDS, lte: until }, limit: 100 }, STRIPE_CLIENT_CALL)) {
    const charge = typeof d.charge === "string" ? d.charge : d.charge.id;
    const pi = (typeof d.payment_intent === "string" ? d.payment_intent : d.payment_intent?.id) ?? intents.get(charge) ?? null;
    if (pi && [...intents.values()].includes(pi)) stripeDisputes.push({ id: d.id, paymentIntent: pi, amount: d.amount, status: d.status });
  }
  // Orders placed in the window, plus orders that the look-back sessions and charges point at (REV-12): a prior-day order matches its own Stripe record.
  const start = new Date(since * 1000);
  const end = new Date(until * 1000);
  const intentIds = [...new Set([...charges.flatMap((c) => c.paymentIntent ? [c.paymentIntent] : []), ...sessions.flatMap((s) => s.orderEditId && s.paymentIntent ? [s.paymentIntent] : [])])];
  const sessionIds = sessions.map((s) => s.id);
  // An order edit's payment link is paid with a payment intent of its own, recorded as a Stripe sale of the order it was for (orders/payment-intents.ts).
  const editSales = intentIds.length ? await db.select({ orderId: paymentTransactions.orderId }).from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId),
    inArray(paymentTransactions.providerPaymentId, intentIds), eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.status, "succeeded"))) : [];
  const editedIds = [...new Set(editSales.map((t) => t.orderId))];
  const rows = await db.select().from(orders).where(and(eq(orders.orgId, orgId), or(
    and(gte(orders.placedAt, start), lte(orders.placedAt, end)),
    sessionIds.length ? inArray(orders.stripeCheckoutSessionId, sessionIds) : undefined,
    intentIds.length ? inArray(orders.stripePaymentIntentId, intentIds) : undefined,
    editedIds.length ? inArray(orders.id, editedIds) : undefined,
  )));
  const inWindow = (order: typeof orders.$inferSelect) => order.placedAt >= start && order.placedAt <= end;
  const current = rows.filter(inWindow);
  // A subscription renewal's order is compared with its Stripe invoice (REV-13).
  const invoices: StripeInvoiceRecord[] = [];
  for (const order of current) {
    if (!order.stripeInvoiceId || order.stripeCheckoutSessionId !== `invoice:${order.stripeInvoiceId}`) continue;
    try {
      const invoice = await stripe.retrieveInvoice(order.stripeInvoiceId, STRIPE_CLIENT_CALL);
      invoices.push({ id: invoice.id, status: invoice.status, amountPaid: invoice.amount_paid, currency: invoice.currency });
    } catch (error) {
      if ((error as { code?: string })?.code !== "resource_missing") throw error;
    }
  }
  const differences = reconcile({
    sessions, charges, invoices, disputes: stripeDisputes,
    orders: await loadOrderRecords(db, orgId, rows, inWindow),
  });
  return { differences, sessions: sessions.length, charges: charges.length, orders: current.length, otherEnv };
}

/** One order row as the comparison reads it, with what it needs from the order's other tables. `inWindow` says whether the order's own records are compared (REV-12). */
export async function loadOrderRecords(db: Db, orgId: string, rows: (typeof orders.$inferSelect)[], inWindow: (order: typeof orders.$inferSelect) => boolean): Promise<OrderRecord[]> {
  const ids = rows.map((o) => o.id);
  const refundRows = ids.length ? await db.select().from(refunds).where(and(eq(refunds.orgId, orgId), inArray(refunds.orderId, ids))) : [];
  const gifts = ids.length ? await db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId),
    inArray(paymentTransactions.orderId, ids), inArray(paymentTransactions.provider, ["gift_card", "store_credit"]), eq(paymentTransactions.status, "succeeded"))) : [];
  const disputeRows = ids.length ? await db.select().from(disputes).where(and(eq(disputes.orgId, orgId), inArray(disputes.orderId, ids))) : [];
  const dispTx = ids.length ? await db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), inArray(paymentTransactions.orderId, ids), eq(paymentTransactions.kind, "dispute"), eq(paymentTransactions.status, "succeeded"))) : [];
  // What each order's edits collected (all of it is in captured_minor), and the part paid through Stripe, by payment intent.
  const editPaid = ids.length ? await db.select({ orderId: orderEdits.orderId, paid: sql<string>`sum(${orderEdits.paidMinor})` }).from(orderEdits)
    .where(and(eq(orderEdits.orgId, orgId), inArray(orderEdits.orderId, ids))).groupBy(orderEdits.orderId) : [];
  const stripeSales = ids.length ? await db.select({ orderId: paymentTransactions.orderId, paymentIntent: sql<string>`${paymentTransactions.providerPaymentId}`, paid: sql<string>`sum(${paymentTransactions.amountMinor})` })
    .from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), inArray(paymentTransactions.orderId, ids), eq(paymentTransactions.kind, "sale"),
      eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.status, "succeeded"), like(paymentTransactions.providerPaymentId, "pi\\_%")))
    .groupBy(paymentTransactions.orderId, paymentTransactions.providerPaymentId) : [];
  const checkoutIds = rows.flatMap((o) => (o.checkoutId ? [o.checkoutId] : []));
  const snapshots = checkoutIds.length ? await db.select({ id: checkouts.id, gift: checkouts.giftCardMinor, storeCredit: checkouts.storeCreditMinor }).from(checkouts).where(and(eq(checkouts.orgId, orgId),
    inArray(checkouts.id, checkoutIds))) : [];
  return rows.map((o) => {
    const snap = snapshots.find((c) => c.id === o.checkoutId);
    return {
      inWindow: inWindow(o), invoiceId: o.stripeInvoiceId, number: o.number, stripeSessionId: o.stripeCheckoutSessionId, paymentIntent: o.stripePaymentIntentId, currency: o.currency, totalMinor: o.totalMinor,
      giftApplied: snap ? sumMinor([snap.gift, snap.storeCredit]) : undefined, giftCaptured: gifts.filter((t) => t.orderId === o.id && t.kind === "sale").reduce((sum, t) => sum + t.amountMinor, 0n),
      stripeAmountTotalMinor: o.stripeAmountTotalMinor ?? 0n, capturedMinor: o.capturedMinor, refundedMinor: o.refundedMinor - gifts.filter((t) => t.orderId === o.id && t.kind === "refund").reduce((sum, t) => sum + t.amountMinor, 0n), attentionReason: o.attentionReason,
      disputes: disputeRows.filter((r) => r.orderId === o.id && r.stripeDisputeId !== null).map((r) => ({ stripeDisputeId: r.stripeDisputeId!, status: r.status, outcome: r.outcome, amountMinor: r.amountMinor })),
      disputeLossMinor: dispTx.filter((t) => t.orderId === o.id).reduce((sum, t) => sum + t.amountMinor, 0n),
      refunds: refundRows.filter((r) => r.orderId === o.id && !r.giftTransactionId).map((r) => ({ stripeRefundId: r.stripeRefundId, amountMinor: r.amountMinor, status: r.status, paymentIntent: r.paymentIntent })),
      // An exchange balance paid (db/0719) is, like an edit's payment, in capturedMinor and never on the order's own session.
      editPaidMinor: BigInt(editPaid.find((e) => e.orderId === o.id)?.paid ?? 0) + o.exchangePaidMinor,
      editPayments: stripeSales.filter((t) => t.orderId === o.id && t.paymentIntent !== o.stripePaymentIntentId).map((t) => ({ paymentIntent: t.paymentIntent, paidMinor: BigInt(t.paid) })),
    };
  });
}
