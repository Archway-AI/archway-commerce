import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { flagRefundTax, saleKeptByStripe } from "../checkout/refund-tax-plan.ts";
import { refusedByStripe, STRIPE_CLIENT_CALL, TaxReconciliationError, type StripePort, type TaxReversalLine } from "../checkout/stripe.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { checkouts, editTaxTransfers, orderEdits, orderEditTaxPayments, orders, refunds } from "../db/schema.ts";
import type { OrderRow } from "./common.ts";
import { balanceAtTotal, editAmountsOwed } from "./edit-balance.ts";
import { editSaleLines, hasSingleTaxLine, sameRate } from "./edit-sale-lines.ts";
import { orderTaxTransaction } from "../tax/order-tax.ts";
import { minorAsNumber, negateMinor, shareMinorRounded, subtractMinor, sumMinor } from "../money/money.ts";

type Edit = typeof orderEdits.$inferSelect;
const min = (a: bigint, b: bigint) => a < b ? a : b;
const grossCredit = (credit: { amountMinor: string; taxMinor: string }) => sumMinor([BigInt(credit.amountMinor), BigInt(credit.taxMinor)]);
const creditsOf = (edit: Edit) => edit.changes.flatMap((c, index) => c.taxCredit ? [{ ...c.taxCredit, id: `${edit.id}/${index}`, lineId: c.lineId }] : []);
const purchaseAmount = (edit: Edit) => sumMinor([edit.priceDifferenceMinor, ...creditsOf(edit).map(c => grossCredit(c))]);

/** Under the order lock, reserve the original merchandise that pays for different merchandise, before either can be refunded. */
export async function applyMerchandiseCredits(tx: Tx, order: OrderRow, edit: Edit) {
  if (order.financialStatus === "pending") return;
  if (!edit.changes.some(c => c.taxCredit) && !edit.taxCalculationId) return;
  const scope = and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.orderId, order.id));
  const before = await tx.select().from(orderEdits).where(and(scope, ne(orderEdits.id, edit.id))).orderBy(orderEdits.createdAt, orderEdits.id);
  const newCredits = creditsOf(edit);
  if (newCredits.some(c => c.needsReconciliation)) {
    await flagRefundTax(tx, order.orgId, order.id, `Order edit ${edit.id} reduces a line bought on more than one tax sale; reconciliation required`);
  }
  const owedBefore = await balanceAtTotal(tx, order, sumMinor([order.totalMinor, ...before.map(entry => entry.priceDifferenceMinor)]));
  const due = await editAmountsOwed(tx, before, owedBefore);
  for (const source of before) {
    if (!source.exchangeSaleMinor || source.taxTransactionId || source.taxReconciliationError ||
      sumMinor([source.exchangeFundedMinor, source.allocatedPaidMinor ?? 0n]) >= source.exchangeSaleMinor) continue;
    const removed = newCredits.filter(c => c.sourceEditId === source.id);
    if (!removed.length) continue;
    const fullyCancelled = sumMinor(removed.map(c => grossCredit(c))) === source.exchangeSaleMinor &&
      source.changes.filter(c => c.op === "add").every(c => removed.some(credit => credit.lineId === c.lineId));
    const reason = `Order edit ${source.id} changed its partly credit-funded lines before its tax sale was recorded; reconciliation required`;
    await tx.update(orderEdits).set(fullyCancelled ? { exchangeSaleMinor: 0n } : { taxReconciliationError: reason })
      .where(and(scope, eq(orderEdits.id, source.id)));
    if (!fullyCancelled) await flagRefundTax(tx, order.orgId, order.id, reason);
  }
  const sources = newCredits.map(c => ({ credit: c, current: true }));
  const destinations = due.filter(d => d.amount > 0n && d.edit.taxCalculationId).map(d => ({ edit: d.edit, room: d.amount }));
  if (edit.taxCalculationId) {
    destinations.push({ edit, room: purchaseAmount(edit) });
    if (owedBefore < 0n) {
      for (const previous of before) sources.push(...creditsOf(previous).map(c => ({ credit: c, current: false })));
    }
  }
  if (!sources.length || !destinations.length) return;
  const reserved = await tx.select().from(editTaxTransfers).where(and(eq(editTaxTransfers.orgId, order.orgId), eq(editTaxTransfers.orderId, order.id)));
  const priorRefunds = await tx.select({ legs: refunds.taxReversalLegs, amount: refunds.amountMinor, status: refunds.status }).from(refunds)
    .where(and(eq(refunds.orgId, order.orgId), eq(refunds.orderId, order.id)));
  const used = new Map<string, bigint>();
  for (const t of reserved) used.set(t.creditId, sumMinor([used.get(t.creditId) ?? 0n, t.grossMinor]));
  for (const refund of priorRefunds.filter(r => r.status !== "failed")) for (const leg of refund.legs ?? []) {
    if (leg.creditId) used.set(leg.creditId, sumMinor([used.get(leg.creditId) ?? 0n, BigInt(leg.amountMinor)]));
  }
  // A previous reversal consumed capacity even if a later failed refund produced a replacement tax sale.
  const spent = new Map<string | null, bigint>();
  const debit = (id: string | null, n: bigint) => spent.set(id, sumMinor([spent.get(id) ?? 0n, n]));
  for (const transfer of reserved) debit(transfer.sourceEditId, transfer.grossMinor);
  for (const refund of priorRefunds) for (const leg of refund.legs ?? []) {
    if (leg.reversalId || refund.status !== "failed") debit(leg.sourceEditId, BigInt(leg.amountMinor));
  }
  const unidentified = sumMinor(priorRefunds.filter(r => r.status !== "failed" && !r.legs).map(r => r.amount));
  // When Stripe keeps the order's own sale, a credit pays for an edit's merchandise by coming off that edit's own sale as a flat amount
  // (settleMerchandiseCredits). That money is gone from the edit's sale as surely as a refund of it, whether or not the reversal has been sent yet.
  // A credit it is later asked to give back must fit what is left, or the sale is reversed for more than it holds.
  const [checkout] = order.checkoutId ? await tx.select({ sale: checkouts.taxTransactionId, calc: checkouts.taxCalculationId }).from(checkouts)
    .where(and(eq(checkouts.orgId, order.orgId), eq(checkouts.id, order.checkoutId))) : [];
  const kept = saleKeptByStripe(checkout?.sale ?? order.taxTransactionId, checkout?.calc ?? order.taxCalculationId);
  const flat = new Map<string, bigint>();
  const takeFlat = (t: { sourceEditId: string | null; editId: string; grossMinor: bigint }) => {
    if (kept && t.sourceEditId === null) flat.set(t.editId, sumMinor([flat.get(t.editId) ?? 0n, t.grossMinor]));
  };
  for (const transfer of reserved) if (!transfer.error && transfer.reversalId !== "not-recorded") takeFlat(transfer);
  let carried = negateMinor(owedBefore);
  for (const { credit, current } of sources) {
    const gross = grossCredit(credit);
    let consumed = used.get(credit.id) ?? 0n;
    // Taking an unpaid item back cancels its own debt first. It supplies no money for the next purchase.
    const ownDebt = due.find(d => d.edit.id === credit.sourceEditId);
    if (ownDebt) consumed = sumMinor([consumed, min(ownDebt.amount, gross)]);
    const taxAt = (n: bigint) => shareMinorRounded(n, BigInt(credit.taxMinor), gross);
    for (const dest of destinations) {
      if ((!current && dest.edit.id !== edit.id) || dest.edit.id === credit.sourceEditId || dest.room <= 0n) continue;
      const amount = min(dest.room, current ? subtractMinor(gross, consumed) : min(carried, subtractMinor(gross, consumed)));
      if (amount <= 0n) continue;
      const tax = subtractMinor(taxAt(sumMinor([consumed, amount])), taxAt(consumed));
      const partial = (dest.edit.allocatedPaidMinor ?? dest.edit.paidMinor) > 0n && dest.edit.exchangeSaleMinor === null;
      const reason = partial ? `Order edit ${dest.edit.id} has an earlier partial tax payment and a merchandise credit; reconciliation required` : null;
      if (reason) await flagRefundTax(tx, order.orgId, order.id, reason);
      const source = before.find(e => e.id === credit.sourceEditId);
      const sold = source ? (source.taxRecordedMinor || source.exchangeSaleMinor || source.allocatedPaidMinor || source.paidMinor)
        : order.manualTaxSaleMinor ?? order.totalMinor;
      const capacity = subtractMinor(sold, unidentified, spent.get(credit.sourceEditId) ?? 0n, credit.sourceEditId ? flat.get(credit.sourceEditId) ?? 0n : 0n);
      const error = amount > capacity ? `Order edit ${dest.edit.id} cannot map credit ${credit.id} to sufficient original tax sale capacity; reconciliation required` : null;
      if (error) await flagRefundTax(tx, order.orgId, order.id, error);
      debit(credit.sourceEditId, amount);
      if (!error) takeFlat({ sourceEditId: credit.sourceEditId, editId: dest.edit.id, grossMinor: amount });
      await tx.insert(editTaxTransfers).values({ orgId: order.orgId, orderId: order.id, editId: dest.edit.id, creditId: credit.id,
        sourceEditId: credit.sourceEditId, reference: credit.needsReconciliation ? null : credit.reference, grossMinor: amount, taxMinor: tax, error });
      await tx.update(orderEdits).set({ exchangeSaleMinor: purchaseAmount(dest.edit),
        exchangeFundedMinor: sql`${orderEdits.exchangeFundedMinor} + ${amount}`, ...(reason ? { taxReconciliationError: reason } : {}) })
        .where(and(eq(orderEdits.orgId, order.orgId), eq(orderEdits.id, dest.edit.id)));
      consumed = sumMinor([consumed, amount]);
      dest.room = subtractMinor(dest.room, amount);
      if (!current) carried = subtractMinor(carried, amount);
    }
  }
}

/**
 * How a credit comes off the sale of the merchandise it pays for, when Stripe keeps the credit's own sale (the sale still holds the credited
 * merchandise at its rate). At the same rate a flat reversal takes the credit's gross off at the right tax. At another rate (the tax rate
 * changed between the sale and the edit, lesson 3) a flat reversal would take the credit off at the new rate: the credit's own net and tax
 * are taken off one line of that sale instead, when the line can give them back; when none can, the order needs a person.
 */
async function creditLinesOnDestination(db: Db, t: typeof editTaxTransfers.$inferSelect): Promise<TaxReversalLine[] | null> {
  const net = subtractMinor(t.grossMinor, t.taxMinor);
  // The edit's sale holds one line per line the edit added to or raised, named by the order line's id (edit-tax-quote.ts), with the money
  // and tax the edit put on it.
  const [edit] = await db.select({ changes: orderEdits.changes }).from(orderEdits).where(and(eq(orderEdits.orgId, t.orgId), eq(orderEdits.id, t.editId)));
  const lines = editSaleLines(edit?.changes ?? []);
  // An edit made before its changes recorded their tax cannot show a rate: it keeps the flat reversal it always had.
  if (!lines.length || lines.every(l => sameRate(l, net, t.taxMinor))) return null;
  // What earlier credits already took off this sale.
  const earlier = await db.select({ gross: editTaxTransfers.grossMinor, tax: editTaxTransfers.taxMinor }).from(editTaxTransfers).where(and(eq(editTaxTransfers.orgId, t.orgId),
    eq(editTaxTransfers.editId, t.editId), ne(editTaxTransfers.creditId, t.creditId), isNotNull(editTaxTransfers.reversalId), ne(editTaxTransfers.reversalId, "not-recorded")));
  const takenNet = sumMinor(earlier.map(e => subtractMinor(e.gross, e.tax)));
  const takenTax = sumMinor(earlier.map(e => e.tax));
  const line = lines.find(l => subtractMinor(l.net, takenNet) >= net && subtractMinor(l.tax, takenTax) >= t.taxMinor);
  if (!line) {
    throw new TaxReconciliationError(`Order edit ${t.editId}: credit ${t.creditId} was taxed at another rate than the merchandise it pays for (${t.taxMinor} tax on ${net}), and that merchandise's sale cannot give back its tax; reconciliation required`);
  }
  return [{ reference: line.reference, amountMinor: minorAsNumber(net), taxMinor: minorAsNumber(t.taxMinor) }];
}

/**
 * Why a credit's reversal cannot be made, for the transfer and the order's flag: a reconciliation the engine found, or a reversal Stripe refused
 * outright (a fixed sentence, not Stripe's message). Anything else (an outage, an unknown outcome) is thrown, and the sweep tries again.
 */
function settleFailure(error: unknown, t: typeof editTaxTransfers.$inferSelect): string {
  if (error instanceof TaxReconciliationError) return error.message;
  if (refusedByStripe(error)) return `Stripe refused the tax reversal of order edit ${t.editId} credit ${t.creditId}; reconciliation required`;
  throw error;
}

/** The reservation is immutable. Each external reversal has a stable key independent of retry or sweep order. */
export async function settleMerchandiseCredits(db: Db, stripe: StripePort, orgId?: string, orderId?: string) {
  const pending = await db.select().from(editTaxTransfers).where(and(orgId ? eq(editTaxTransfers.orgId, orgId) : undefined,
    orderId ? eq(editTaxTransfers.orderId, orderId) : undefined, isNull(editTaxTransfers.reversalId), isNull(editTaxTransfers.error))).orderBy(sql`random()`).limit(50);
  for (const t of pending) {
    const where = and(eq(editTaxTransfers.orgId, t.orgId), eq(editTaxTransfers.editId, t.editId), eq(editTaxTransfers.creditId, t.creditId));
    let transaction: string | null;
    let reference = t.reference;
    if (t.sourceEditId) {
      const [source] = await db.select().from(orderEdits).where(and(eq(orderEdits.orgId, t.orgId), eq(orderEdits.id, t.sourceEditId)));
      const shares = await db.select().from(orderEditTaxPayments).where(and(eq(orderEditTaxPayments.orgId, t.orgId), eq(orderEditTaxPayments.editId, t.sourceEditId))).limit(2);
      if (source.exchangeSaleMinor === 0n && !source.taxTransactionId) {
        await db.update(editTaxTransfers).set({ reversalId: "not-recorded" }).where(where);
        continue;
      }
      transaction = shares.length > 1 ? null : source.taxTransactionId;
      if (reference && shares.length === 1 && shares[0].calculationId !== source.taxCollectionCalculationId) {
        reference = hasSingleTaxLine(source.changes) ? source.id : null;
      }
      if (!transaction && ((shares.length === 1 && !shares[0].reconciliationError) ||
        (source.exchangeSaleMinor !== null && !source.taxReconciliationError))) continue;
    } else {
      transaction = await orderTaxTransaction(db, t.orgId, t.orderId);
      if (!transaction) {
        const [original] = await db.select({ calculation: orders.taxCalculationId, checkoutCalculation: checkouts.taxCalculationId })
          .from(orders).leftJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
          .where(and(eq(orders.orgId, t.orgId), eq(orders.id, t.orderId)));
        if (original.calculation || original.checkoutCalculation) continue;
        // Stripe keeps the original sale (Checkout with automatic tax, or an invoice), and the engine cannot reverse it. That sale still holds the
        // credited merchandise, which now pays for the destination's: take the credit off the destination's own sale, so what is recorded is the net.
        const [destination] = await db.select({ sale: orderEdits.taxTransactionId }).from(orderEdits).where(and(eq(orderEdits.orgId, t.orgId), eq(orderEdits.id, t.editId)));
        if (!destination.sale) continue;
        try {
          const key = `edit-credit-${t.editId}-${t.creditId}`;
          const lines = await creditLinesOnDestination(db, t);
          const reversed = await stripe.reverseTax(destination.sale, minorAsNumber(t.grossMinor), key, key, STRIPE_CLIENT_CALL, ...(lines ? [lines] : []));
          await db.update(editTaxTransfers).set({ reversalId: reversed.id }).where(where);
        } catch (error) {
          const message = settleFailure(error, t);
          await withTx(db, async tx => {
            await tx.update(editTaxTransfers).set({ error: message }).where(where);
            await flagRefundTax(tx, t.orgId, t.orderId, message);
          });
        }
        continue;
      }
    }
    try {
      if (!transaction || !reference) throw new TaxReconciliationError(`Order edit ${t.editId} cannot identify the original tax sale line for credit ${t.creditId}; reconciliation required`);
      const key = `edit-credit-${t.editId}-${t.creditId}`;
      const reversed = await stripe.reverseTax(transaction, minorAsNumber(t.grossMinor), key, key, STRIPE_CLIENT_CALL,
        [{ reference, amountMinor: minorAsNumber(subtractMinor(t.grossMinor, t.taxMinor)), taxMinor: minorAsNumber(t.taxMinor) }]);
      await db.update(editTaxTransfers).set({ reversalId: reversed.id }).where(where);
    } catch (error) {
      const message = settleFailure(error, t);
      await withTx(db, async tx => {
        await tx.update(editTaxTransfers).set({ error: message }).where(where);
        await flagRefundTax(tx, t.orgId, t.orderId, message);
      });
    }
  }
}
