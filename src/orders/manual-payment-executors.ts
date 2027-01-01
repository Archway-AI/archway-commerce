import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { StripePort } from "../checkout/stripe.ts";
import type { Db } from "../db/client.ts";
import { orderEdits, orderLines, orders, paymentTransactions } from "../db/schema.ts";
import type { Executors } from "../governance/run.ts";
import { paymentsShopMessage, servesShop } from "../ops/payments-shop.ts";
import { quoteOrderTax } from "../tax/order-tax.ts";
import { TaxError } from "../tax/quote.ts";
import { currentTotal, lineNetAt } from "./edit.ts";
import { orderPayload, queueEvent } from "./common.ts";
import { buildOrderSnapshot } from "../events/archway-v1.ts";
import { computePaidSnapshotEligibility } from "./fulfillment-eligibility.ts";
import { applyEditPayment, editPaymentAllocation, paymentShares } from "./edit-balance.ts";
import { changePaymentTerms } from "./payment-terms.ts";
import { manualAmount } from "./manual-payment.ts";
import { orderBrief } from "./views.ts";
import { mergeByReference, storedLineNetMinor } from "../money/tax-inclusive.ts";
import { multiplyMinor, subtractMinor, sumMinor } from "../money/money.ts";

function paymentReceipt(order: typeof orders.$inferSelect, transaction: Pick<typeof paymentTransactions.$inferSelect, "id" | "amountMinor">) {
  return { order: orderBrief(order), transaction: { id: transaction.id, kind: "manual", amountMinor: transaction.amountMinor.toString(), currency: order.currency } };
}

type PaymentPort = { stripe?: StripePort; paymentsShop?: string };
type ManualTax = { calculationId: string | null; editIds: string[]; editBudget: bigint };

async function reducedDraftTax(db: Db, deps: PaymentPort, order: typeof orders.$inferSelect): Promise<ManualTax | null> {
  if (!order.manualPayment || !order.taxCalculationId || order.financialStatus !== "pending") return null;
  const { orgId, id } = order;
  const edits = await db.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, id)));
  if (!edits.length) return null;
  const items = await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, id))).orderBy(orderLines.id);
  let originalCredit = 0n;
  for (const line of items.filter(line => !line.addedByEditId)) {
    const original = sumMinor([subtractMinor(multiplyMinor(line.unitPriceMinor, BigInt(line.quantity)), line.discountMinor), line.taxMinor]);
    const current = sumMinor([lineNetAt(line, line.editedQuantity ?? line.quantity), line.editedTaxMinor ?? line.taxMinor]);
    if (original > current) originalCredit = sumMinor([originalCredit, subtractMinor(original, current)]);
  }
  if (originalCredit === 0n) return null;
  if (!servesShop(deps.paymentsShop, orgId)) throw userError(409, ["id"], paymentsShopMessage, "PAYMENTS_SHOP_MISMATCH");
  const rows = items.flatMap(line => {
    const quantity = line.editedQuantity ?? line.quantity;
    return quantity > 0 ? [{ reference: line.taxReference ?? line.id, productId: line.productId, variantId: line.variantId, quantity, unitPriceMinor: line.unitPriceMinor,
      discountMinor: subtractMinor(multiplyMinor(line.unitPriceMinor, BigInt(quantity)), lineNetAt(line, quantity)),
      taxMinor: line.editedTaxMinor ?? line.taxMinor }] : [];
  });
  const lines = mergeByReference(rows, l => l.reference, ["taxMinor"]);
  const tax = sumMinor([order.taxMinor, ...edits.map(edit => edit.taxDifferenceMinor)]);
  const base = sumMinor([order.shippingMinor, ...rows.map(storedLineNetMinor)]);
  try {
    const sale = await quoteOrderTax(db, deps.stripe, order, rows, `manual-payment-${order.id}-${order.version}`);
    if (tax !== sale.taxMinor || sumMinor([base, tax]) !== currentTotal(order, edits) ||
        lines.some(line => (sale.lineTaxes?.[line.reference] ?? 0n) !== line.taxMinor)) {
      throw new TaxError("NOT_RECALCULABLE", "The tax on the remaining items differs from the draft's quoted tax. Review the order before marking it paid.");
    }
    return { calculationId: sale.calculationId, editIds: edits.map(edit => edit.id), editBudget: subtractMinor(sumMinor([base, tax]), subtractMinor(order.totalMinor, originalCredit)) };
  } catch (error) {
    if (!(error instanceof TaxError)) throw error;
    throw userError(409, ["id"], error.message, "TAX_RECALCULATION_REQUIRED");
  }
}

export function manualPaymentExecutors(write: Write, deps: PaymentPort): Executors {
  const settle = (snapshotVersion: number | undefined, quote: ManualTax | null) => write(200, async (tx, orgId, params, requestId) => {
    const where = and(eq(orders.orgId, orgId), eq(orders.id, String(params.id)));
    const [order] = await tx.select().from(orders).where(where).for("update");
    if (!order) throw userError(404, ["id"], "Order not found.", "NOT_FOUND");
    // The payment can commit before governance receives the result. Only its original request may resume it.
    const [recorded] = await tx.select({ id: paymentTransactions.id, amountMinor: paymentTransactions.amountMinor }).from(paymentTransactions).where(and(
      eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, order.id),
      eq(paymentTransactions.kind, "manual"), eq(paymentTransactions.providerEventId, requestId),
    ));
    if (recorded) return paymentReceipt(order, recorded);
    const amount = await manualAmount(tx, order);
    if (amount.toString() !== params.amountMinor) throw userError(409, ["id"], "The outstanding amount changed after this payment was requested.", "INVALID");
    if (order.taxCalculationId && snapshotVersion !== order.version) {
      throw userError(409, ["id"], "The order changed while its payment tax was calculated. Retry the payment.", "TERMS_CHANGED");
    }
    const id = randomUUIDv7();
    const editBalance = amount - order.totalMinor;
    const editBudget = quote?.editBudget ?? editBalance;
    const allocation = await editPaymentAllocation(tx, order, editBudget, editBudget > 0n ? editBudget : 0n);
    const now = new Date();
    await tx.insert(paymentTransactions).values({
      orgId, id, orderId: order.id, kind: "manual", provider: "manual", status: "succeeded",
      amountMinor: amount, currency: order.currency, providerEventId: requestId, stripeObjectId: `manual_${id}`, editAllocations: { ...Object.fromEntries((quote?.editIds ?? []).map(editId => [editId, "0"])), ...paymentShares(allocation) },
    });
    await applyEditPayment(tx, allocation, id, "manual", now, !!quote);
    await tx.update(orderLines).set({ manualPaidQuantity: sql`coalesce(${orderLines.editedQuantity}, ${orderLines.quantity})` })
      .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    const [paid] = await tx.update(orders).set({
      financialStatus: "paid", capturedMinor: amount, manualPaidEditMinor: editBalance,
      ...(order.manualPaymentTerms && { manualPaymentTerms: { ...order.manualPaymentTerms, completedAt: now.toISOString(), updatedAt: now.toISOString() } }),
      ...(quote ? { taxCalculationId: quote.calculationId, manualTaxSaleMinor: amount } : {}),
      updatedAt: now, version: sql`${orders.version} + 1`,
    }).where(where).returning();
    const eligibility = await computePaidSnapshotEligibility(tx, paid, { now, timing: "separate" });
    const snapshot = await buildOrderSnapshot(tx, paid, { totalMinorOverride: amount, eligibility });
    await queueEvent(tx, orgId, "orders/paid", orderPayload(paid, { number: paid.number, totalMinor: amount.toString(), transaction_id: id, separate_payment: true, payment_minor: amount.toString(), payment_gateway_names: ["manual"] }), undefined, snapshot);
    return paymentReceipt(paid, { id, amountMinor: amount });
  });
  return {
    "cm.order.payment_terms": write(200, changePaymentTerms),
    "cm.order.mark_as_paid": async (ctx, params) => {
      const [order] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, String(params.id))));
      const quote = order ? await reducedDraftTax(ctx.db, deps, order) : null;
      return settle(order?.version, quote)(ctx, params);
    },
  };
}
