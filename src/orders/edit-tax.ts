import { hasSingleTaxLine } from "./edit-sale-lines.ts";
import { settleMerchandiseCredits } from "./edit-tax-transfers.ts";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { STRIPE_CLIENT_CALL, type StripePort } from "../checkout/stripe.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { orderEdits, orderEditTaxPayments, orders } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { addressOf, quoteTax } from "../tax/quote.ts";
import { orderPayload, queueEvent } from "./common.ts";
import { subtractMinor } from "../money/money.ts";

const pendingEditTax = () => and(
  gt(orderEdits.taxDifferenceMinor, 0n),
  gt(orderEdits.priceDifferenceMinor, 0n),
  sql`coalesce(${orderEdits.allocatedPaidMinor}, ${orderEdits.paidMinor}) > 0`,
  isNull(orderEdits.taxTransactionId),
);

type Sale = {
  orgId: string; editId: string; orderId: string; paymentId: string | null; amount: bigint;
  tax: bigint; calculation: string | null; createdAt: Date; reference: string;
};

const byEdit = (sale: Sale) => and(eq(orderEdits.orgId, sale.orgId), eq(orderEdits.id, sale.editId));
const byPayment = (sale: Sale, paymentId: string) => and(eq(orderEditTaxPayments.orgId, sale.orgId),
  eq(orderEditTaxPayments.editId, sale.editId), eq(orderEditTaxPayments.paymentId, paymentId));
// Lock order: the order first, as an edit commit and db/0732 take it, then the edit's rows. The other way round the two deadlock.
const lockOrderOf = (tx: Tx, sale: Sale) => tx.select({ id: orders.id }).from(orders)
  .where(and(eq(orders.orgId, sale.orgId), eq(orders.id, sale.orderId))).for("no key update");

async function flagTax(db: Db, sale: Sale, reason: string) {
  const label = sale.paymentId ? `Order edit ${sale.editId}, payment ${sale.paymentId}` : `Order edit ${sale.editId}`;
  const message = `${label} needs tax reconciliation: ${reason}.`;
  await withTx(db, async (tx) => {
    await lockOrderOf(tx, sale);
    const changed = sale.paymentId
      ? await tx.update(orderEditTaxPayments).set({ reconciliationError: message })
        .where(and(byPayment(sale, sale.paymentId), isNull(orderEditTaxPayments.reconciliationError))).returning({ id: orderEditTaxPayments.editId })
      : await tx.update(orderEdits).set({ taxReconciliationError: message })
        .where(and(byEdit(sale), isNull(orderEdits.taxReconciliationError))).returning({ id: orderEdits.id });
    if (!changed.length) return;
    const [order] = await tx.update(orders).set({
      attentionReason: sql`concat_ws('; ', nullif(${orders.attentionReason}, ''), ${message}::text)`,
      version: sql`${orders.version} + 1`, updatedAt: new Date(),
    }).where(and(eq(orders.orgId, sale.orgId), eq(orders.id, sale.orderId))).returning();
    await queueEvent(tx, sale.orgId, "orders/updated", orderPayload(order, { attention_reason: order.attentionReason }));
  });
}

async function calculationFor(db: Db, stripe: StripePort, sale: Sale): Promise<string | null> {
  if (sale.calculation) return sale.calculation;
  if (!sale.paymentId) {
    await flagTax(db, sale, "the historical payment has no matching collection calculation");
    return null;
  }
  const [edit] = await db.select({ changes: orderEdits.changes }).from(orderEdits).where(byEdit(sale));
  if (!hasSingleTaxLine(edit.changes)) {
    await flagTax(db, sale, "the partial payment cannot be assigned to a single quoted line");
    return null;
  }
  const [order] = await db.select().from(orders).where(and(eq(orders.orgId, sale.orgId), eq(orders.id, sale.orderId)));
  const quote = await quoteTax("stripe_tax", stripe, {
    scope: sale.reference, currency: order.currency, address: addressOf(order.shippingAddress) ?? addressOf(order.billingAddress),
    shippingMinor: 0n, exempt: false, inclusive: order.taxesIncluded,
    lines: [{ reference: sale.editId, quantity: 1, amountMinor: order.taxesIncluded ? sale.amount : subtractMinor(sale.amount, sale.tax) }],
    // Stripe accepts tax dates up to 31 days in the past. An older quote must also match the historical tax exactly.
    ...(Date.now() - sale.createdAt.getTime() < 30 * 86400_000 ? { taxDate: Math.floor(sale.createdAt.getTime() / 1000) } : {}),
  });
  if (!quote.calculationId || quote.taxMinor !== sale.tax) {
    await flagTax(db, sale, `Stripe quoted ${quote.taxMinor} tax on a payment containing ${sale.tax}`);
    return null;
  }
  const where = byPayment(sale, sale.paymentId);
  await db.update(orderEditTaxPayments).set({ calculationId: quote.calculationId })
    .where(and(where, isNull(orderEditTaxPayments.calculationId)));
  const [saved] = await db.select({ id: orderEditTaxPayments.calculationId }).from(orderEditTaxPayments).where(where);
  return saved.id;
}

async function recordSale(db: Db, stripe: StripePort | undefined, sale: Sale): Promise<boolean> {
  if (!stripe) throw new Error("Stripe is not configured on this server, so the edit tax cannot be recorded");
  const calculation = await calculationFor(db, stripe, sale);
  if (!calculation) return false;
  let recorded;
  try {
    recorded = await stripe.recordTax(calculation, sale.reference, STRIPE_CLIENT_CALL);
  } catch (error) {
    if (Date.now() - sale.createdAt.getTime() >= 90 * 86400_000) {
      await flagTax(db, sale, "Stripe could not record the historical collection calculation");
    }
    throw error;
  }
  return withTx(db, async (tx) => {
    await lockOrderOf(tx, sale);
    if (sale.paymentId) {
      const booked = await tx.update(orderEditTaxPayments).set({ taxTransactionId: recorded.id })
        .where(and(byPayment(sale, sale.paymentId), isNull(orderEditTaxPayments.taxTransactionId))).returning({ id: orderEditTaxPayments.editId });
      if (!booked.length) return false;
    }
    const updated = await tx.update(orderEdits).set({
      taxTransactionId: sql`coalesce(${orderEdits.taxTransactionId}, ${recorded.id})`,
      taxRecordedMinor: sql`${orderEdits.taxRecordedMinor} + ${sale.amount}`,
    }).where(and(byEdit(sale), sale.paymentId ? undefined : isNull(orderEdits.taxTransactionId))).returning({ id: orderEdits.id });
    return updated.length > 0;
  });
}

async function pendingSales(db: Db, orgId?: string, orderId?: string): Promise<Sale[]> {
  const scope = and(orgId ? eq(orderEdits.orgId, orgId) : undefined, orderId ? eq(orderEdits.orderId, orderId) : undefined);
  const identity = { orgId: orderEdits.orgId, orderId: orderEdits.orderId, editId: orderEdits.id, createdAt: orderEdits.createdAt };
  const payments = await db.select({ ...identity, paymentId: orderEditTaxPayments.paymentId, reference: orderEditTaxPayments.reference,
    amount: orderEditTaxPayments.amountMinor, tax: orderEditTaxPayments.taxMinor, calculation: orderEditTaxPayments.calculationId })
    .from(orderEditTaxPayments).innerJoin(orderEdits, and(eq(orderEdits.orgId, orderEditTaxPayments.orgId), eq(orderEdits.id, orderEditTaxPayments.editId)))
    .where(and(scope, isNull(orderEditTaxPayments.taxTransactionId), isNull(orderEditTaxPayments.reconciliationError))).orderBy(sql`random()`).limit(50);
  const legacy = await db.select({ ...identity, difference: orderEdits.priceDifferenceMinor, tax: orderEdits.taxDifferenceMinor,
    allocated: orderEdits.allocatedPaidMinor, paid: orderEdits.paidMinor, calculation: orderEdits.taxCollectionCalculationId })
    .from(orderEdits).where(and(scope, pendingEditTax(), isNull(orderEdits.exchangeSaleMinor), isNull(orderEdits.allocatedTaxMinor), isNull(orderEdits.taxReconciliationError))).orderBy(sql`random()`).limit(50);
  const exchanges = await db.select({ ...identity, amount: orderEdits.exchangeSaleMinor, calculation: orderEdits.taxCalculationId }).from(orderEdits)
    .where(and(scope, gt(orderEdits.exchangeSaleMinor, 0n), sql`${orderEdits.exchangeSaleMinor} <= ${orderEdits.exchangeFundedMinor} + coalesce(${orderEdits.allocatedPaidMinor}, 0)`,
      isNull(orderEdits.taxTransactionId), isNull(orderEdits.taxReconciliationError))).limit(50);
  return [...payments, ...exchanges.map(edit => ({ ...edit, amount: edit.amount!, tax: 0n, paymentId: null, reference: `tax-collect-${edit.editId}` })), ...legacy.map((edit) => {
    const paid = edit.allocated ?? edit.paid;
    return { ...edit, paymentId: null, amount: edit.difference, reference: `tax-collect-${edit.editId}`,
      calculation: paid >= edit.difference ? edit.calculation : null };
  })];
}

export async function settleOrderEditTaxes(db: Db, stripe: StripePort | undefined, orgId: string, paymentEditId: string): Promise<void> {
  const [paymentEdit] = await db.select({ orderId: orderEdits.orderId }).from(orderEdits)
    .where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.id, paymentEditId)));
  if (!paymentEdit) return;
  let failure: Error | undefined;
  for (const sale of await pendingSales(db, orgId, paymentEdit.orderId)) {
    try { await recordSale(db, stripe, sale); }
    catch (error) { failure ??= error instanceof Error ? error : new Error(String(error)); }
  }
  if (stripe) await settleMerchandiseCredits(db, stripe, orgId, paymentEdit.orderId);
  if (failure) throw failure;
}

export async function settleEditTaxQuietly(db: Db, stripe: StripePort | undefined, orgId: string, editId: string): Promise<void> {
  try { await settleOrderEditTaxes(db, stripe, orgId, editId); }
  catch (error) { logger.error("order_edit.tax_record_failed", error, { orgId, editId }); }
}

export async function sweepEditTax(db: Db, stripe: StripePort, paymentsShop?: string): Promise<{ recorded: number; failed: number }> {
  const result = { recorded: 0, failed: 0 };
  for (const sale of await pendingSales(db, paymentsShop)) {
    try { if (await recordSale(db, stripe, sale)) result.recorded++; }
    catch (error) { result.failed++; logger.error("order_edit.tax_sweep_failed", error, { orgId: sale.orgId, editId: sale.editId }); }
  }
  try { await settleMerchandiseCredits(db, stripe, paymentsShop); }
  catch (error) { result.failed++; logger.error("order_edit.tax_credit_sweep_failed", error, { orgId: paymentsShop }); }
  return result;
}
