// The Stripe payment intents behind an order's money. The order has the one it was placed with (cm__orders.stripe_payment_intent_id). Money an order
// edit collected by payment link was paid with a payment intent of its own, recorded as a succeeded Stripe `sale` transaction. A refund returns money to
// the payment that holds it, so refunds are made in legs, one per payment intent (refund.ts), and Stripe's refund events find their order through either.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, getTableColumns, isNull, ne, or, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { insertShape, prepared, projection } from "../db/prepared.ts";
import { disputes, orderEdits, orders, paymentTransactions, refunds, type ReturnTaxCredit } from "../db/schema.ts";
import { assertStripeRoute } from "../payments/events.ts";
import type { Route } from "../payments/port.ts";
import { balanceAtTotal } from "./edit-balance.ts";
import type { OrderRow } from "./common.ts";
import { negateMinor, subtractMinor, sumMinor } from "../money/money.ts";

type Source = Pick<OrderRow, "paymentProvider" | "providerAccountId" | "merchantAccountId">;
export function stripeAccountFields({ providerAccountId, merchantAccountId }: Source) {
  return { providerAccountId, merchantAccountId };
}

/** Before backfill a child row may have no route. A known route must agree in full. */
export function routeMatches(order: Source, child: Omit<Source, "paymentProvider"> & Partial<Pick<Source, "paymentProvider">>) {
  if (child.paymentProvider && child.paymentProvider !== order.paymentProvider) return false;
  if (!child.providerAccountId && !child.merchantAccountId) return !child.paymentProvider;
  return child.providerAccountId === order.providerAccountId && child.merchantAccountId === order.merchantAccountId;
}

type StripeSale = Pick<typeof paymentTransactions.$inferInsert,
  "orgId" | "orderId" | "stripeObjectId" | "stripeSessionId" | "amountMinor" | "currency" | "providerCurrency" | "providerEventId" | "createdAt" | "editAllocations" | "providerChargeId"> & { stripeObjectId: string };

export async function attachStripeSaleIntent(tx: Tx, orgId: string, sessionId: string, intentId: string, orderId: string) {
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
  if (!order || (order.paymentProvider && order.paymentProvider !== "stripe")) throw new Error("Missing Stripe sale owner");
  const [sale] = await tx.update(paymentTransactions).set({ providerPaymentId: intentId }).where(and(
    eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, orderId), eq(paymentTransactions.provider, "stripe"),
    eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.status, "succeeded"), sql`coalesce(${paymentTransactions.providerSessionId}, ${paymentTransactions.stripeSessionId}) = ${sessionId}`,
    eq(paymentTransactions.providerPaymentId, sessionId),
  )).returning();
  if (sale && !routeMatches(order, sale)) throw new Error("Sale promotion route mismatch");
  // The subscription invoice writer can link a previously unnamed intent after placement.
  if ((order.providerSessionId ?? order.stripeCheckoutSessionId) === sessionId && order.stripePaymentIntentId === intentId) {
    if (order.providerPaymentId && order.providerPaymentId !== intentId) throw new Error("Sale promotion payment mismatch");
    if (!order.providerPaymentId) {
      await tx.update(orders).set({
        providerPaymentId: intentId, providerInvoiceId: order.providerInvoiceId ?? order.stripeInvoiceId,
        providerChargeId: order.providerChargeId ?? order.stripeChargeId,
      }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
    }
  }
  return sale;
}

const saleInsert = insertShape(paymentTransactions, [
  "providerAccountId", "merchantAccountId", "providerObjectId", "providerSessionId", "providerChargeId",
  "orgId", "id", "orderId", "stripeObjectId", "stripeSessionId", "amountMinor", "currency", "providerCurrency", "providerEventId",
  "createdAt", "editAllocations", "provider", "providerPaymentId", "kind", "status",
]);
const saleResult = projection(getTableColumns(paymentTransactions));
const insertSale = prepared<[unknown, ...unknown[]], typeof paymentTransactions.$inferSelect>("record_stripe_sale", sql`
  ${saleInsert.statement} on conflict do nothing returning ${saleResult.columns}`, saleResult);

export async function recordStripeSale(tx: Tx, sale: StripeSale, route?: Route | null, lockedOrder?: OrderRow) {
  const order = lockedOrder ?? (await tx.select().from(orders)
    .where(and(eq(orders.orgId, sale.orgId), eq(orders.id, sale.orderId))).for("update"))[0];
  if (!order || order.orgId !== sale.orgId || order.id !== sale.orderId) throw new Error("Missing sale owner");
  await assertStripeRoute(tx, sale.orgId, order, route);
  const [inserted] = await insertSale(tx, ...saleInsert.bind({
    ...sale, ...stripeAccountFields(order), providerObjectId: sale.stripeObjectId, providerSessionId: sale.stripeSessionId,
    id: randomUUIDv7(), provider: "stripe", providerPaymentId: sale.stripeObjectId, kind: "sale", status: "succeeded",
  }));
  if (inserted) return { transaction: inserted, inserted: true };

  const [existing] = await tx.select().from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, sale.orgId), eq(paymentTransactions.provider, "stripe"),
    eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.status, "succeeded"),
    or(eq(paymentTransactions.providerPaymentId, sale.stripeObjectId),
      sale.stripeSessionId ? sql`coalesce(${paymentTransactions.providerSessionId}, ${paymentTransactions.stripeSessionId}) = ${sale.stripeSessionId}` : undefined),
  )).limit(1).for("update");
  if (!existing) throw new Error("Stripe sale insert conflicted without a matching successful payment");
  if (!routeMatches(order, existing)) {
    throw new Error("Stripe sale belongs to a different payment route");
  }
  if (existing.orderId === sale.orderId && sale.stripeSessionId && existing.providerPaymentId === sale.stripeSessionId && sale.stripeObjectId !== sale.stripeSessionId) {
    const transaction = await attachStripeSaleIntent(tx, sale.orgId, sale.stripeSessionId, sale.stripeObjectId, existing.orderId);
    if (transaction) return { transaction, inserted: false };
  }
  return { transaction: existing, inserted: false };
}

/** A real payment intent id. A payment that arrived without one is recorded under its Checkout session id, which Stripe cannot refund. */
const REAL_INTENT = "pi\\_%";

/**
 * The order a payment intent paid for: the one it was placed with, or the one an order edit's payment link collected for. Locked when asked.
 * Undefined when no order here has it.
 */
export async function orderOfPaymentIntent(q: Queryable, orgId: string, paymentIntent: string, lock = false): Promise<OrderRow | undefined> {
  const own = q.select().from(orders).where(and(eq(orders.orgId, orgId), or(isNull(orders.paymentProvider), eq(orders.paymentProvider, "stripe")),
    or(eq(orders.providerPaymentId, paymentIntent), and(isNull(orders.providerPaymentId), eq(orders.stripePaymentIntentId, paymentIntent)))));
  const [placed] = await (lock ? own.for("update") : own);
  if (placed) return placed;
  const [sale] = await q.select({ orderId: paymentTransactions.orderId, providerAccountId: paymentTransactions.providerAccountId, merchantAccountId: paymentTransactions.merchantAccountId }).from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.providerPaymentId, paymentIntent), eq(paymentTransactions.kind, "sale"),
    eq(paymentTransactions.provider, "stripe"), eq(paymentTransactions.status, "succeeded"))).limit(1);
  if (!sale) return undefined;
  const byId = q.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, sale.orderId)));
  const [owner] = await (lock ? byId.for("update") : byId);
  if (owner?.paymentProvider && owner.paymentProvider !== "stripe") return undefined;
  if (!owner || !routeMatches(owner, sale)) return undefined;
  return owner;
}

const editSales = prepared<[orgId: string, orderId: string, ownIntent: string, pattern: string], { paymentIntent: string; paid: string }>("order_edit_stripe_sales", sql`
  select provider_payment_id as "paymentIntent", sum(amount_minor)::text as paid from base.cm__payment_transactions
  where org_id = $1 and order_id = $2 and kind = 'sale' and provider = 'stripe' and status = 'succeeded'
    and provider_payment_id like $4 and provider_payment_id <> $3
  group by provider_payment_id order by min(created_at) desc, provider_payment_id`);

/** What the order's edits collected through Stripe, by payment intent, newest payment first. Money taken another way ("manual:...") is not here: Stripe does not hold it. */
export async function editPayments(q: Queryable, order: Pick<OrderRow, "orgId" | "id" | "stripePaymentIntentId"> & Partial<Pick<OrderRow, "providerPaymentId">>): Promise<{ paymentIntent: string; paidMinor: bigint }[]> {
  const rows = await editSales(q, order.orgId, order.id, order.providerPaymentId ?? order.stripePaymentIntentId ?? "", REAL_INTENT);
  return rows.map((r) => ({ paymentIntent: r.paymentIntent, paidMinor: BigInt(r.paid) }));
}

type OrderPayment = Pick<OrderRow, "orgId" | "id" | "stripePaymentIntentId" | "stripeAmountTotalMinor">
  & Partial<Pick<OrderRow, "providerPaymentId" | "providerAmountTotalMinor">>;

function paymentTotal(order: OrderPayment) {
  const amount = order.providerAmountTotalMinor ?? order.stripeAmountTotalMinor;
  if (amount === null) throw new Error("Order has no payment total");
  return amount;
}

/** What Stripe holds for the order: its own payment and what its edits collected. */
export async function stripePaidMinor(q: Queryable, order: OrderPayment): Promise<bigint> {
  return sumMinor([paymentTotal(order), ...(await editPayments(q, order)).map(p => p.paidMinor)]);
}

export type RefundLeg = { paymentIntent: string; /** The order's own payment intent. */ own: boolean; /** What this payment can still return: what it holds less the refunds made against it, pending ones included. */ roomMinor: bigint };

/** The payments a Stripe refund can go to, in the order it should use them: the edits' payments, newest first, then the order's own. */
export async function refundLegs(q: Queryable, order: OrderPayment): Promise<RefundLeg[]> {
  const own = order.providerPaymentId ?? order.stripePaymentIntentId;
  const refundedIntent = sql<string | null>`coalesce(${refunds.providerPaymentId}, ${refunds.paymentIntent})`;
  const taken = await q.select({ paymentIntent: refundedIntent, amount: sql<string>`coalesce(sum(${refunds.amountMinor}), 0)` }).from(refunds).where(and(
    eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), isNull(refunds.giftTransactionId), ne(refunds.status, "failed"))).groupBy(refundedIntent);
  // Legacy placement refunds have no override. Merge them with neutral rows naming the same intent.
  const takenBy = new Map<string, bigint>();
  for (const r of taken) {
    const key = r.paymentIntent ?? own ?? "";
    takenBy.set(key, sumMinor([takenBy.get(key) ?? 0n, BigInt(r.amount)]));
  }
  // A payment in dispute (open, or lost) cannot be refunded: Stripe refuses it (charge_disputed), and a refund asked of it would fail whole. It has no room.
  const disputedIntent = sql<string | null>`coalesce(${disputes.providerPaymentId}, ${disputes.paymentIntent})`;
  const frozen = new Set((await q.select({ paymentIntent: disputedIntent }).from(disputes).where(and(
    eq(disputes.orgId, order.orgId), eq(disputes.orderId, order.id), sql`${disputedIntent} is not null`, sql`(${disputes.closedAt} is null or ${disputes.outcome} = 'lost')`))).map((r) => r.paymentIntent));
  const room = (held: bigint, key: string) => { const left = subtractMinor(held, takenBy.get(key) ?? 0n); return left > 0n && !frozen.has(key) ? left : 0n; };
  const legs: RefundLeg[] = (await editPayments(q, order)).map((p) => ({ paymentIntent: p.paymentIntent, own: false, roomMinor: room(p.paidMinor, p.paymentIntent) }));
  if (own) legs.push({ paymentIntent: own, own: true, roomMinor: room(paymentTotal(order), own) });
  return legs;
}

/** Spreads an amount over the legs in order, each up to its room. `rest` is what no leg can take. */
export function allocateLegs(legs: RefundLeg[], amount: bigint): { legs: (RefundLeg & { amountMinor: bigint })[]; rest: bigint } {
  let rest = amount;
  const out: (RefundLeg & { amountMinor: bigint })[] = [];
  for (const leg of legs) {
    const take = rest < leg.roomMinor ? rest : leg.roomMinor;
    if (take <= 0n) continue;
    out.push({ ...leg, amountMinor: take });
    rest -= take;
  }
  return { legs: out, rest };
}

export const totalRoom = (legs: RefundLeg[]): bigint => legs.reduce((sum, l) => sum + l.roomMinor, 0n);

/** A credit for removed merchandise returns to the payment that bought it, up to that payment's remaining room. */
export async function allocateOrderRefund(q: Queryable, order: OrderRow, amount: bigint, returned?: ReturnTaxCredit[]) {
  const legs = await refundLegs(q, order);
  if (legs.length < 2) return allocateLegs(legs, amount);
  const edits = await q.select().from(orderEdits).where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id))).orderBy(orderEdits.createdAt, orderEdits.id);
  const current = sumMinor([order.totalMinor, ...edits.map(edit => edit.priceDifferenceMinor)]);
  let creditLeft = returned ? amount : negateMinor(await balanceAtTotal(q, order, current));
  if (creditLeft <= 0n) return allocateLegs(legs, amount);
  const prior = await q.select({ legs: refunds.taxReversalLegs }).from(refunds)
    .where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id), ne(refunds.status, "failed")));
  const applied = new Map<string, bigint>();
  for (const r of prior) for (const part of r.legs ?? []) {
    if (part.creditId) applied.set(part.creditId, sumMinor([applied.get(part.creditId) ?? 0n, BigInt(part.amountMinor)]));
  }
  const sales = await q.select({ intent: paymentTransactions.providerPaymentId, allocations: paymentTransactions.editAllocations }).from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, order.orgId), eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.kind, "sale"), eq(paymentTransactions.status, "succeeded")));
  const preferred = new Map<string, bigint>();
  const credits = returned ?? edits.flatMap(edit => {
    if (edit.priceDifferenceMinor >= 0n || (edit.balanceMinor !== null && edit.balanceMinor >= 0n)) return [];
    return edit.changes.flatMap((change, index) => change.taxCredit ? [{ ...change.taxCredit, id: `${edit.id}/${index}` }] : []);
  });
  for (const credit of credits) {
    const remainingCredit = subtractMinor(sumMinor([BigInt(credit.amountMinor), BigInt(credit.taxMinor)]), returned ? 0n : applied.get(credit.id) ?? 0n);
    let wanted = remainingCredit < creditLeft ? remainingCredit : creditLeft;
    for (const leg of legs) {
      if (wanted <= 0n) break;
      const allocated = credit.sourceEditId ? sales.find(s => s.intent === leg.paymentIntent)?.allocations?.[credit.sourceEditId] : null;
      if (credit.sourceEditId ? !allocated : !leg.own) continue;
      const earlier = preferred.get(leg.paymentIntent) ?? 0n;
      let room = subtractMinor(leg.roomMinor, earlier);
      if (allocated && BigInt(allocated) < room) room = BigInt(allocated);
      const share = room < wanted ? room : wanted;
      preferred.set(leg.paymentIntent, sumMinor([earlier, share]));
      wanted = subtractMinor(wanted, share);
      creditLeft = subtractMinor(creditLeft, share);
    }
  }
  // Keep a single Stripe refund per intent even when it returns both a line credit and additional money.
  const first = legs.map(l => ({ ...l, roomMinor: preferred.get(l.paymentIntent) ?? 0n }));
  const preferredRefund = allocateLegs(first, amount);
  const byIntent = new Map(preferredRefund.legs.map(l => [l.paymentIntent, l.amountMinor]));
  const rest = allocateLegs(legs.map(l => ({ ...l, roomMinor: subtractMinor(l.roomMinor, byIntent.get(l.paymentIntent) ?? 0n) })), preferredRefund.rest);
  for (const leg of rest.legs) byIntent.set(leg.paymentIntent, sumMinor([byIntent.get(leg.paymentIntent) ?? 0n, leg.amountMinor]));
  return { rest: rest.rest, legs: Array.from(byIntent, ([intent, amountMinor]) => ({ ...legs.find(l => l.paymentIntent === intent)!, amountMinor })) };
}
