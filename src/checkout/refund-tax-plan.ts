import { and, asc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { checkouts, editTaxTransfers, orderEdits, orderEditTaxPayments, orderLines, orders, paymentTransactions, refundLines, refunds, type EditTaxCredit, type RefundTaxLeg } from "../db/schema.ts";
import { orderPayload, queueEvent } from "../orders/common.ts";
import { editSaleLines, hasSingleTaxLine, sameRate } from "../orders/edit-sale-lines.ts";
import { minorAsNumber, negateMinor, shareMinorRounded, subtractMinor, sumMinor } from "../money/money.ts";
import { mergeByReference } from "../money/tax-inclusive.ts";
import { assessTaxSplit, lineNetMinor, TAX_SPLIT_FLAG } from "../money/tax-split.ts";

export const NOT_RECORDED = "not-recorded";

/**
 * `keptByStripe`: the engine holds no transaction for this sale and is not waiting to record one (see `saleKeptByStripe`): Stripe recorded it itself (a
 * Checkout Session with automatic tax, or an invoice) and lowers it when that charge is refunded (docs.stripe.com/tax/reports;
 * docs.stripe.com/tax/invoicing/refunds), or the order was placed before Stripe Tax and has no sale at all. The engine has no transaction to reverse and
 * needs none for a refund of that charge. A refund that returns its money another way (a gift card) is not seen by Stripe, so it is flagged.
 */
type Sale = { sourceEditId: string | null; transaction: string | null; paymentIntent: string | null; available: bigint; pending: boolean; lineReference?: string | null; unmappable?: boolean; keptByStripe?: boolean };
type Credit = EditTaxCredit & { id: string; createdAt: Date; used: bigint };
type Refund = typeof refunds.$inferSelect;
/**
 * A line of an edit's sale after credits at another rate came off it. `net` and `tax`: what Stripe's line holds after every reversal planned so far.
 * `own`: the tax of the order's own units still on that line. `credit`: the credits that came off the line (their tax and gross), and how much of
 * their gross refunds have since taken back from the kept original sale, where the credits' tax still sits.
 */
type Held = { net: bigint; tax: bigint; own: bigint; credit: { tax: bigint; gross: bigint; kept: bigint } };
/** By `${transaction}|${reference}`; "unknown" when the engine cannot tell which line a credit came off, or what a flat reversal took from it. */
type LineLeft = Map<string, Held | "unknown">;

/** The tax of the credits that came off a line and still sits on the kept sale: their tax less what refunds of that charge took back at the credits' own mix. */
const creditTaxOnKeptSale = (h: Held) => h.credit.gross > 0n ? subtractMinor(h.credit.tax, shareMinorRounded(min(h.credit.kept, h.credit.gross), h.credit.tax, h.credit.gross)) : 0n;
/**
 * What Stripe holds for the line (the line itself, and its credits' tax on the kept sale) less what the order holds for the units that remain on it. Zero
 * when they agree. This is the one comparison that says whether a plan leaves Stripe with another tax than the order, whatever branch made the legs.
 */
const taxGap = (h: Held) => subtractMinor(sumMinor([h.tax, creditTaxOnKeptSale(h)]), h.own);

const min = (a: bigint, b: bigint) => a < b ? a : b;
const grossOf = (c: EditTaxCredit) => sumMinor([BigInt(c.amountMinor), BigInt(c.taxMinor)]);

export async function flagRefundTax(tx: Tx, orgId: string, orderId: string, reason: string) {
  const [order] = await tx.update(orders).set({
    attentionReason: sql`concat_ws('; ', nullif(${orders.attentionReason}, ''), ${reason}::text)`,
    updatedAt: new Date(), version: sql`${orders.version} + 1`,
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId), sql`strpos(coalesce(${orders.attentionReason}, ''), ${reason}) = 0`)).returning();
  if (order) await queueEvent(tx, orgId, "orders/updated", orderPayload(order, { attention_reason: order.attentionReason }));
}

/**
 * The order's own sale is one the engine holds no transaction for and is not waiting to record: a Stripe Tax checkout or an invoice, whose sale Stripe
 * recorded itself, or an order placed before Stripe Tax whose sale was never recorded at all. settleMerchandiseCredits takes a credit that pays for an
 * edit's merchandise off the edit's own sale for exactly these orders, so the planner must count it the same way (it did only for the first kind).
 */
export const saleKeptByStripe = (original: string | null | undefined, calculation: string | null | undefined) => !original && !calculation;

/** True only when the sale has a committed provider tax transaction (never a pending calculation or Stripe-kept sale). */
export const hasCommittedSaleTransaction = (original: string | null | undefined): boolean =>
  Boolean(original && original !== NOT_RECORDED);

/** True when a tax calculation exists locally but its sale transaction has not committed at the provider yet. */
export const isSaleTransactionPending = (original: string | null | undefined, calculation: string | null | undefined): boolean =>
  !hasCommittedSaleTransaction(original) && Boolean(calculation);

async function flagEstimatedTaxSplit(tx: Tx, orgId: string, order: typeof orders.$inferSelect): Promise<void> {
  if (order.taxMinor <= 0n) return;
  const activeLines = (await tx.select().from(orderLines)
    .where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id))))
    .filter((l) => l.quantity > 0);
  const assessment = assessTaxSplit({
    orderTaxMinor: order.taxMinor,
    lines: activeLines.map((l) => ({ netMinor: lineNetMinor(l.unitPriceMinor, l.quantity, l.discountMinor), taxMinor: l.taxMinor })),
    shipping: { netMinor: order.shippingMinor, taxMinor: order.shippingTaxMinor },
    providerPerLineReversals: false,
  });
  if (!assessment.verified) await flagRefundTax(tx, orgId, order.id, TAX_SPLIT_FLAG);
}

/** Resolves explicit per-line net/tax allocations for a refund row (or its split-tender request group) so provider reversal legs persist exact line splits. */
async function plannedRefundLineSplits(tx: Tx, refund: Refund): Promise<NonNullable<RefundTaxLeg["lines"]> | undefined> {
  if (refund.shippingMinor !== 0n) return undefined;
  const rows = await tx.select({ reference: orderLines.taxReference, net: refundLines.amountMinor, tax: refundLines.taxMinor })
    .from(refundLines).innerJoin(orderLines, and(eq(orderLines.orgId, refundLines.orgId), eq(orderLines.id, refundLines.orderLineId)))
    .where(and(eq(refundLines.orgId, refund.orgId), eq(refundLines.refundId, refund.id))).orderBy(orderLines.id);
  if (rows.length && rows.every((r) => Boolean(r.reference))) {
    const merged = mergeByReference(rows.map(({ reference, net, tax }) => ({ reference: reference!, net, tax })), (line) => line.reference, ["net", "tax"]);
    if (sumMinor(merged.flatMap((line) => [line.net, line.tax])) === refund.amountMinor) {
      return merged.map(({ reference, net, tax }) => ({ reference, amountMinor: minorAsNumber(net), taxMinor: minorAsNumber(tax) }));
    }
  }
  let requestId: string | null = refund.id;
  if (refund.giftTransactionId) {
    const [pt] = await tx.select({ eventId: paymentTransactions.providerEventId }).from(paymentTransactions)
      .where(and(eq(paymentTransactions.orgId, refund.orgId), eq(paymentTransactions.id, refund.giftTransactionId)));
    requestId = pt?.eventId ?? null;
  }
  if (!requestId) return undefined;
  const groupTxIds = (await tx.select({ id: paymentTransactions.id }).from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, refund.orgId), eq(paymentTransactions.orderId, refund.orderId), eq(paymentTransactions.providerEventId, requestId))))
    .map((r) => r.id);
  const siblings = await tx.select().from(refunds).where(and(
    eq(refunds.orgId, refund.orgId), eq(refunds.orderId, refund.orderId), ne(refunds.status, "failed"),
    groupTxIds.length ? or(eq(refunds.id, requestId), inArray(refunds.giftTransactionId, groupTxIds)) : eq(refunds.id, requestId),
  )).orderBy(asc(refunds.createdAt), asc(refunds.id));
  if (siblings.length <= 1 || siblings.some((s) => s.shippingMinor !== 0n)) return undefined;
  const groupRows = await tx.select({ reference: orderLines.taxReference, net: refundLines.amountMinor, tax: refundLines.taxMinor })
    .from(refundLines).innerJoin(orderLines, and(eq(orderLines.orgId, refundLines.orgId), eq(orderLines.id, refundLines.orderLineId)))
    .where(and(eq(refundLines.orgId, refund.orgId), inArray(refundLines.refundId, siblings.map((s) => s.id)))).orderBy(orderLines.id);
  if (!groupRows.length || groupRows.some((r) => !r.reference)) return undefined;
  const pool = mergeByReference(groupRows.map(({ reference, net, tax }) => ({ reference: reference!, net, tax })), (line) => line.reference, ["net", "tax"])
    .map((line) => ({ ...line }));
  if (sumMinor(pool.flatMap((l) => [l.net, l.tax])) !== sumMinor(siblings.map((s) => s.amountMinor)) ||
      sumMinor(pool.map((l) => l.tax)) !== sumMinor(siblings.map((s) => s.taxMinor))) return undefined;
  for (const s of siblings) {
    let needNet = subtractMinor(s.amountMinor, s.taxMinor);
    let needTax = s.taxMinor;
    const allocated = new Map<string, { net: bigint; tax: bigint }>();
    const take = (item: { reference: string; net: bigint; tax: bigint }, net: bigint, tax: bigint) => {
      if (net <= 0n && tax <= 0n) return;
      item.net = subtractMinor(item.net, net);
      item.tax = subtractMinor(item.tax, tax);
      needNet = subtractMinor(needNet, net);
      needTax = subtractMinor(needTax, tax);
      const prev = allocated.get(item.reference);
      allocated.set(item.reference, prev ? { net: sumMinor([prev.net, net]), tax: sumMinor([prev.tax, tax]) } : { net, tax });
    };
    if (needTax > 0n) {
      for (const item of pool) {
        if (needTax <= 0n) break;
        if (item.tax <= 0n) continue;
        if (item.tax <= needTax && item.net <= needNet) {
          take(item, item.net, item.tax);
        } else {
          const t = item.tax < needTax ? item.tax : needTax;
          const propNet = shareMinorRounded(t, item.net, item.tax);
          const n = propNet < needNet ? (propNet < item.net ? propNet : item.net) : (needNet < item.net ? needNet : item.net);
          take(item, n, t);
        }
      }
    }
    if (needNet > 0n) {
      for (const item of pool) {
        if (needNet <= 0n) break;
        if (item.net <= 0n || item.tax > 0n) continue;
        take(item, item.net < needNet ? item.net : needNet, 0n);
      }
      for (const item of pool) {
        if (needNet <= 0n) break;
        if (item.net <= 0n) continue;
        take(item, item.net < needNet ? item.net : needNet, 0n);
      }
    }
    if (needNet !== 0n || needTax !== 0n) return undefined;
    if (s.id === refund.id) {
      return [...allocated.entries()].map(([reference, { net, tax }]) => ({ reference, amountMinor: minorAsNumber(net), taxMinor: minorAsNumber(tax) }));
    }
  }
  return undefined;
}

/** Reserve each sale's remaining refundable amount under the order lock, before sending any external requests. */
export async function reserveRefundTax(db: Db, orgId: string, orderId: string): Promise<void> {
  await withTx(db, async tx => {
    const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
    if (!order) return;
    const rows = await tx.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderId))).orderBy(refunds.createdAt, refunds.id);
    if (!rows.some(r => !r.taxReversalLegs && (r.status === "succeeded" || r.taxReversalId))) return;
    const [checkout] = order.checkoutId ? await tx.select({ sale: checkouts.taxTransactionId, calc: checkouts.taxCalculationId }).from(checkouts)
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, order.checkoutId))) : [];
    const original = checkout?.sale ?? order.taxTransactionId;
    const calc = checkout?.calc ?? order.taxCalculationId;
    const sales: Sale[] = [{ sourceEditId: null, transaction: original, paymentIntent: order.stripePaymentIntentId, available: order.manualTaxSaleMinor ?? order.totalMinor,
      pending: isSaleTransactionPending(original, calc),
      keptByStripe: saleKeptByStripe(original, calc) }];
    const edits = await tx.select().from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, orderId))).orderBy(orderEdits.createdAt, orderEdits.id);
    const payments = await tx.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, orgId), eq(paymentTransactions.orderId, orderId),
      inArray(paymentTransactions.kind, ["sale", "manual"]), eq(paymentTransactions.status, "succeeded")));
    const combined = order.manualTaxSaleMinor !== null ? payments.find(p => p.kind === "manual")?.editAllocations : null;
    const allocations = await tx.select({ editId: orderEditTaxPayments.editId, sale: orderEditTaxPayments.taxTransactionId, amount: orderEditTaxPayments.amountMinor,
      intent: paymentTransactions.stripeObjectId, calculation: orderEditTaxPayments.calculationId, error: orderEditTaxPayments.reconciliationError }).from(orderEditTaxPayments)
      .innerJoin(paymentTransactions, and(eq(paymentTransactions.orgId, orderEditTaxPayments.orgId), eq(paymentTransactions.id, orderEditTaxPayments.paymentId)))
      .where(and(eq(orderEditTaxPayments.orgId, orgId), eq(paymentTransactions.orderId, orderId))).orderBy(paymentTransactions.createdAt, paymentTransactions.id);
    // A late link may collect more than was owed. That excess goes back first and never carried tax.
    for (const payment of payments) {
      if (payment.kind !== "sale" || !payment.editAllocations || payment.stripeObjectId === order.stripePaymentIntentId) continue;
      const applied = sumMinor(Object.values(payment.editAllocations).map(amount => BigInt(amount)));
      if (payment.amountMinor > applied) sales.push({ sourceEditId: null, transaction: null, paymentIntent: payment.stripeObjectId,
        available: subtractMinor(payment.amountMinor, applied), pending: false });
    }
    const transfers = await tx.select().from(editTaxTransfers).where(and(eq(editTaxTransfers.orgId, orgId), eq(editTaxTransfers.orderId, orderId)))
      .orderBy(editTaxTransfers.createdAt, editTaxTransfers.editId, editTaxTransfers.creditId);
    const credits: Credit[] = [];
    for (const edit of edits) {
      if (edit.priceDifferenceMinor < 0n && combined?.[edit.id] === undefined && (edit.balanceMinor === null || edit.balanceMinor < 0n)) {
        for (const [index, change] of edit.changes.entries()) {
          const credit = change.taxCredit;
          if (credit) credits.push({ ...credit, id: `${edit.id}/${index}`, createdAt: edit.createdAt,
            used: sumMinor(transfers.filter(t => t.creditId === `${edit.id}/${index}`).map(t => t.grossMinor)),
            sourceEditId: credit.sourceEditId && combined?.[credit.sourceEditId] !== undefined ? null : credit.sourceEditId });
        }
      }
      if (edit.exchangeSaleMinor !== null && !edit.taxReconciliationError) {
        for (const payment of payments) {
          const amount = payment.editAllocations?.[edit.id];
          if (amount) sales.push({ sourceEditId: edit.id, transaction: edit.taxTransactionId, available: BigInt(amount),
            paymentIntent: payment.stripeObjectId, pending: !edit.taxTransactionId && edit.exchangeSaleMinor > 0n });
        }
        continue;
      }
      const shares = allocations.filter(a => a.editId === edit.id);
      for (const a of shares) sales.push({ sourceEditId: edit.id, transaction: a.sale, available: a.amount, paymentIntent: a.intent, pending: !a.sale && !a.error, unmappable: !!a.error,
        ...(a.calculation !== edit.taxCollectionCalculationId ? { lineReference: hasSingleTaxLine(edit.changes) ? edit.id : null } : {}) });
      if (combined?.[edit.id] !== undefined) continue;
      const paidWithoutTax = payments.filter(p => p.editAllocations?.[edit.id] && !shares.some(a => a.intent === p.stripeObjectId));
      for (const p of paidWithoutTax) sales.push({ sourceEditId: edit.id, transaction: null, paymentIntent: p.stripeObjectId,
        available: BigInt(p.editAllocations![edit.id]), pending: false });
      if (shares.length || paidWithoutTax.length) continue;

      // Older edit payments wrote the allocation timestamp and the sale transaction in the same order-locked payment booking.
      const paid = edit.allocatedPaidMinor ?? edit.paidMinor;
      if (!edit.taxTransactionId && !(paid > 0n && edit.taxDifferenceMinor > 0n)) continue;
      const matches = payments.filter(p => p.editAllocations?.[edit.id] || (edit.paidAt && p.createdAt.getTime() === edit.paidAt.getTime()));
      sales.push({ sourceEditId: edit.id, transaction: edit.taxTransactionId, available: edit.taxTransactionId ? edit.taxRecordedMinor : paid,
        paymentIntent: matches.length === 1 ? matches[0].stripeObjectId : null, pending: !edit.taxTransactionId && !edit.taxReconciliationError, unmappable: !!edit.taxReconciliationError });
    }
    // Tender follows the credit across the exchange. Each part now buys the destination merchandise on its own tax sale.
    // Credit from a sale Stripe keeps stays on that sale: the destination's own sale was recorded net of it (settleMerchandiseCredits), and a refund
    // of the charge lowers Stripe's sale.
    for (const t of transfers) {
      const destination = edits.find(e => e.id === t.editId)!;
      const source = sales.filter(s => s.sourceEditId === t.sourceEditId &&
        (t.sourceEditId !== null || s.paymentIntent === order.stripePaymentIntentId));
      const kept = t.sourceEditId === null && sales[0].keptByStripe === true;
      const transaction = kept ? null : destination.taxTransactionId;
      let left = t.grossMinor;
      for (const s of source) {
        const part = min(left, s.available);
        if (part <= 0n) continue;
        s.available = subtractMinor(s.available, part);
        left = subtractMinor(left, part);
        const funded = sales.find(part => part.sourceEditId === t.editId && part.transaction === transaction && part.paymentIntent === s.paymentIntent);
        if (funded) funded.available = sumMinor([funded.available, part]);
        else sales.push({ sourceEditId: t.editId, transaction, paymentIntent: s.paymentIntent, available: part,
          pending: !kept && !destination.taxTransactionId && destination.exchangeSaleMinor !== 0n && !destination.taxReconciliationError, ...(kept ? { keptByStripe: true } : {}) });
      }
    }
    if (sales[0].pending && rows.some((r) => !r.taxReversalLegs && (r.status === "succeeded" || r.taxReversalId) && r.amountMinor < order.capturedMinor)) {
      await flagEstimatedTaxSplit(tx, orgId, order);
    }
    if (!sales.some(s => s.transaction) && !credits.some(c => BigInt(c.taxMinor) > 0n) && !rows.some(r => (r.taxReversalId === NOT_RECORDED || r.returnTaxCredits) && !r.taxReversalLegs)) return;

    // A credit taxed at another rate than the merchandise it pays for came off one line of the edit's own sale as its own net and tax
    // (edit-tax-transfers.ts creditLinesOnDestination), so that line holds less than the edit put on it, and at another mix. A refund's reversal of
    // that line takes what it holds. The transfer does not record its line: only a one-line sale says which, so on a sale of more lines the line is unknown.
    const lineLeft: LineLeft = new Map();
    /** The same lines by reference alone: a leg on the kept sale names the line it takes back, not the edit's sale. */
    const lineByReference = new Map<string, Held | "unknown">();
    if (sales[0].keptByStripe) for (const edit of edits) {
      if (!edit.taxTransactionId) continue;
      const mine = transfers.filter(t => t.editId === edit.id && t.sourceEditId === null && !t.error && t.reversalId !== NOT_RECORDED);
      const lines = editSaleLines(edit.changes);
      if (!mine.some(t => lines.some(l => !sameRate(l, subtractMinor(t.grossMinor, t.taxMinor), t.taxMinor)))) continue;
      if (lines.length !== 1) {
        for (const l of lines) lineLeft.set(`${edit.taxTransactionId}|${l.reference}`, "unknown");
        continue;
      }
      const held: Held = { net: lines[0].net, tax: lines[0].tax, own: lines[0].tax, credit: { tax: 0n, gross: 0n, kept: 0n } };
      for (const t of mine) {
        // A credit at the line's rate came off flat: Stripe takes it from the one line in proportion.
        const gross = sumMinor([held.net, held.tax]);
        const tax = !sameRate(lines[0], subtractMinor(t.grossMinor, t.taxMinor), t.taxMinor) ? t.taxMinor : gross > 0n ? shareMinorRounded(t.grossMinor, held.tax, gross) : 0n;
        held.net = subtractMinor(held.net, subtractMinor(t.grossMinor, tax));
        held.tax = subtractMinor(held.tax, tax);
        held.credit.tax = sumMinor([held.credit.tax, tax]);
        held.credit.gross = sumMinor([held.credit.gross, t.grossMinor]);
      }
      lineLeft.set(`${edit.taxTransactionId}|${lines[0].reference}`, held);
      // A second sale of the same order line (raised again by another edit) makes neither line's units knowable.
      const other = lineByReference.get(lines[0].reference);
      lineByReference.set(lines[0].reference, other ? "unknown" : held);
      if (other && other !== "unknown") for (const [key, value] of lineLeft) if (value === other) lineLeft.set(key, "unknown");
      if (other) lineLeft.set(`${edit.taxTransactionId}|${lines[0].reference}`, "unknown");
    }

    // A gift credit may return money for an item bought on a different payment. Preserve that transfer of refundable room.
    const transferred = new Map<string | null, bigint>();
    /** The refund that last took anything off each tracked line, in the order the refunds were made: the one a gap on that line is reported against. */
    const lastTouch = new Map<Held, string>();
    function debit(leg: RefundTaxLeg, row: Refund) {
      const sale = sales.find(s => s.transaction === leg.transaction && s.sourceEditId === leg.sourceEditId && (leg.paymentIntent === undefined || s.paymentIntent === leg.paymentIntent));
      if (sale) sale.available = subtractMinor(sale.available, BigInt(leg.amountMinor));
      if (row.status !== "failed" && (row.stripeRefundId || row.giftTransactionId) && leg.paymentIntent !== undefined) {
        const tender = row.paymentIntent ?? order.stripePaymentIntentId;
        if (tender !== leg.paymentIntent) {
          transferred.set(tender, subtractMinor(transferred.get(tender) ?? 0n, BigInt(leg.amountMinor)));
          transferred.set(leg.paymentIntent, sumMinor([transferred.get(leg.paymentIntent) ?? 0n, BigInt(leg.amountMinor)]));
        }
      }
      if (leg.creditId) {
        const credit = credits.find(c => c.id === leg.creditId);
        if (credit && !leg.correctionId) credit.used = sumMinor([credit.used, BigInt(leg.amountMinor)]);
      }
      for (const line of leg.lines ?? []) {
        const held = leg.transaction ? lineLeft.get(`${leg.transaction}|${line.reference}`) : undefined;
        if (held && held !== "unknown") { held.net = subtractMinor(held.net, BigInt(line.amountMinor)); held.tax = subtractMinor(held.tax, BigInt(line.taxMinor)); }
        const tracked = lineByReference.get(line.reference);
        if (tracked && tracked !== "unknown") {
          lastTouch.set(tracked, row.id);
          // The order's units on the line go back at their own tax, wherever the leg took it; a leg on the kept sale takes the credits' gross back there.
          tracked.own = subtractMinor(tracked.own, BigInt(line.ownTaxMinor ?? line.taxMinor));
          if (!leg.transaction) tracked.credit.kept = sumMinor([tracked.credit.kept, BigInt(line.amountMinor), BigInt(line.taxMinor)]);
        }
      }
    }
    /**
     * Takes a refund's planned legs off the sales and lines, and says whether a leg reverses a tracked sale flat. A flat reversal takes the sale's tax at the
     * sale's own mix, and after a rate change that mix is not the order's split of the units (it cannot be known for a refund that names no line), so the
     * order is flagged and the sale's lines are unknown from then on.
     */
    function takeLegs(legs: readonly RefundTaxLeg[], row: Refund, every: boolean): boolean {
      for (const leg of legs) if (every || (leg.transaction && !leg.needsReconciliation) || row.status !== "failed") debit(leg, row);
      let flat = false;
      for (const leg of legs) {
        if (!leg.transaction || leg.lines?.length || leg.needsReconciliation) continue;
        const prefix = `${leg.transaction}|`;
        for (const [key, value] of lineLeft) if (key.startsWith(prefix) && value !== "unknown") { lineLeft.set(key, "unknown"); flat = true; }
      }
      return flat;
    }

    // A returned refund creates a replacement sale. Stripe cannot reverse the same money twice on the first transaction.
    for (const row of rows) {
      for (const leg of row.taxReversalLegs ?? []) {
        if (!leg.correctionId) continue;
        const originalSale = sales.find(s => s.transaction === leg.transaction);
        sales.push({ sourceEditId: leg.sourceEditId, transaction: leg.correctionId, paymentIntent: leg.paymentIntent ?? originalSale?.paymentIntent ?? row.paymentIntent,
          available: BigInt(leg.amountMinor), pending: false });
      }
    }
    for (const row of rows) {
      for (const leg of row.taxReversalLegs ?? []) if ((leg.transaction && !leg.needsReconciliation) || row.status !== "failed") debit(leg, row);
    }

    // Preserve the original chronological allocation for refunds already settled before per-leg receipts were stored.
    const unplanned = rows.filter(r => !r.taxReversalLegs && (r.taxReversalId || r.status === "succeeded"));
    const recorded = (r: Refund) => Boolean(r.taxReversalId && r.taxReversalId !== NOT_RECORDED);
    unplanned.sort((a, b) => Number(recorded(b)) - Number(recorded(a)));
    const waitingForCorrection = rows.some(r => r.status === "failed" && (r.taxReversalId || r.taxReversalLegs) && r.taxReversalId !== NOT_RECORDED && !r.taxCorrectionId);
    // One refund of money may be several rows (one per payment), booked as Stripe settles each. Until every row is planned, a line may hold the
    // legs of some and not the rest, so the comparison below waits for a run that plans them all.
    let waiting = rows.some(r => r.status === "pending");
    for (const row of unplanned) {
      const historicalSkip = row.taxReversalId === NOT_RECORDED;
      const hasReceipt = recorded(row);
      let ambiguous = false;
      let eligible = sales;
      if (!hasReceipt && row.paymentIntent) {
        eligible = sales.filter(s => s.paymentIntent === row.paymentIntent);
        const knownPayment = payments.find(p => p.stripeObjectId === row.paymentIntent);
        ambiguous = !eligible.length && (!knownPayment?.editAllocations || sales.some(s => s.sourceEditId && !s.paymentIntent));
      } else if (!hasReceipt && (row.giftTransactionId || row.stripeRefundId)) {
        eligible = sales.filter(s => s.paymentIntent === order.stripePaymentIntentId);
      }
      if (historicalSkip && !row.paymentIntent && !row.giftTransactionId && !row.stripeRefundId) ambiguous = sales.length > 1;
      const where = and(eq(refunds.orgId, orgId), eq(refunds.id, row.id));
      if (historicalSkip && !waitingForCorrection && !eligible.some(s => s.pending)
        && sumMinor(eligible.map(s => s.available)) < row.amountMinor) ambiguous = true;
      if ((ambiguous && !row.returnTaxCredits) || (historicalSkip && row.status === "failed")) {
        if (ambiguous && row.status !== "failed") await flagRefundTax(tx, orgId, orderId, `Refund ${row.id} has no identifiable historical tax sale with sufficient refundable capacity; reconciliation required`);
        await tx.update(refunds).set({ taxReversalId: NOT_RECORDED, taxReversalLegs: [] }).where(where);
        continue;
      }
      if (row.returnTaxCredits) {
        const sourceOf = (id: string | null) => id && combined?.[id] !== undefined ? null : id;
        const returned = row.returnTaxCredits.map(c => ({ ...c, sourceEditId: sourceOf(c.sourceEditId), createdAt: row.createdAt, used: 0n }));
        const sourceSales = sales.filter(s => returned.some(c => c.sourceEditId === s.sourceEditId)
          && (s.sourceEditId !== null || s.paymentIntent === order.stripePaymentIntentId));
        if (sourceSales.some(s => s.pending)) {
          if (sales[0].pending && row.amountMinor < order.capturedMinor) await flagEstimatedTaxSplit(tx, orgId, order);
          waiting = true;
          continue;
        }
        const legs: RefundTaxLeg[] = [];
        for (const credit of returned) {
          const source = sourceSales.filter(s => s.sourceEditId === credit.sourceEditId).map(s => ({ ...s,
            available: subtractMinor(s.available, sumMinor(legs.filter(l => l.transaction === s.transaction && l.sourceEditId === s.sourceEditId && l.paymentIntent === s.paymentIntent).map(l => BigInt(l.amountMinor)))) }));
          source.sort((a, b) => Number(b.paymentIntent === (row.paymentIntent ?? order.stripePaymentIntentId)) - Number(a.paymentIntent === (row.paymentIntent ?? order.stripePaymentIntentId)));
          legs.push(...allocate({ ...row, amountMinor: sumMinor([BigInt(credit.amountMinor), BigInt(credit.taxMinor)]) }, source, [credit], lineLeft, legs));
        }
        if (legs.some(l => l.needsReconciliation) || returned.some(c => c.needsReconciliation) || sumMinor(legs.map(l => BigInt(l.amountMinor))) !== row.amountMinor ||
          legs.some(l => !l.transaction && l.paymentIntent !== (row.paymentIntent ?? order.stripePaymentIntentId) && returned.some(c => c.sourceEditId === l.sourceEditId && BigInt(c.taxMinor) > 0n))) {
          await flagRefundTax(tx, orgId, orderId, `Refund ${row.id} cannot reverse the returned lines against their original tax sale; reconciliation required`);
          await tx.update(refunds).set({ taxReversalId: NOT_RECORDED, taxReversalLegs: [] }).where(where);
        } else {
          const flat = takeLegs(legs, row, true);
          await tx.update(refunds).set({ taxReversalLegs: legs }).where(where);
          if (flat) await flagRefundTax(tx, orgId, orderId, FLAT(row.id));
          if ((sales[0].keptByStripe || sales[0].pending) && order.taxMinor > 0n && row.amountMinor < order.capturedMinor
            && legs.some((l) => l.sourceEditId === null && !l.transaction)) {
            await flagEstimatedTaxSplit(tx, orgId, order);
          }
        }
        continue;
      }
      const applicable = credits.filter(c => c.createdAt <= row.createdAt && grossOf(c) > c.used && eligible.some(s => s.sourceEditId === c.sourceEditId));
      if (applicable.length && !hasReceipt) {
        const preferred = eligible.filter(s => applicable.some(c => c.sourceEditId === s.sourceEditId));
        eligible = [...preferred, ...eligible.filter(s => !preferred.includes(s))];
      }
      if (eligible.some(s => s.pending)) {
        if (sales[0].pending && row.amountMinor < order.capturedMinor) await flagEstimatedTaxSplit(tx, orgId, order);
        waiting = true;
        continue;
      }
      if (!hasReceipt && waitingForCorrection && sumMinor(eligible.map(s => s.available)) < row.amountMinor) { waiting = true; continue; }
      const legs = allocate(row, eligible, hasReceipt ? [] : credits, lineLeft);
      if (legs.length === 1 && legs[0].transaction && !legs[0].lines?.length && !legs[0].creditId && !legs[0].needsReconciliation
        && BigInt(legs[0].amountMinor) === row.amountMinor && !lineByReference.size) {
        const lineSplits = await plannedRefundLineSplits(tx, row);
        if (lineSplits?.length) legs[0].lines = lineSplits;
      }
      if (!hasReceipt && (row.stripeRefundId || row.giftTransactionId)) {
        let spill = min(subtractMinor(row.amountMinor, sumMinor(legs.map(l => BigInt(l.amountMinor)))), transferred.get(row.paymentIntent ?? order.stripePaymentIntentId) ?? 0n);
        for (const [intent, transferredRoom] of transferred) {
          if (spill <= 0n) break;
          if (transferredRoom >= 0n) continue;
          const extra = allocate({ ...row, amountMinor: min(spill, negateMinor(transferredRoom)) }, sales.filter(s => s.paymentIntent === intent && !s.pending), [], lineLeft);
          legs.push(...extra);
          spill = subtractMinor(spill, sumMinor(extra.map(l => BigInt(l.amountMinor))));
        }
      }
      if (!hasReceipt && (legs.some(l => l.needsReconciliation) || sumMinor(legs.map(l => BigInt(l.amountMinor))) !== row.amountMinor)) {
        await flagRefundTax(tx, orgId, orderId, `Refund ${row.id} cannot map the whole refund to its original tax sale; reconciliation required`);
      }
      if (row.taxReversalId && row.taxReversalId !== NOT_RECORDED) {
        const last = legs.findLast(l => l.transaction);
        if (last) {
          last.reversalId = row.taxReversalId;
          if (row.taxCorrectionId) {
            last.correctionId = row.taxCorrectionId;
            if (BigInt(last.amountMinor) !== row.amountMinor || legs.filter(l => l.transaction).length !== 1) {
              await flagRefundTax(tx, orgId, orderId, `Refund ${row.id} has a historical correction for a split reversal; verify the corrected tax at Stripe`);
            }
            sales.push({ sourceEditId: last.sourceEditId, transaction: row.taxCorrectionId, available: BigInt(last.amountMinor),
              paymentIntent: last.paymentIntent ?? null, pending: false });
          }
        }
      }
      if (takeLegs(legs, row, false) && !hasReceipt) await flagRefundTax(tx, orgId, orderId, FLAT(row.id));
      await tx.update(refunds).set({ taxReversalLegs: legs, ...(historicalSkip && legs.some(l => l.transaction) ? { taxReversalId: null } : {}) }).where(where);
    }

    // The one check, made on what the plan leaves, whichever branch made the legs and whatever the branch knew: for each tracked line, what Stripe holds for it
    // (the line, and its credits' tax on the kept sale) against what the order holds for the units that remain on it. A refund that left them apart is
    // reported against the refund that last took anything off the line (the same text each run, so it is written once).
    if (!waiting) for (const held of new Set(lineByReference.values())) {
      const id = held === "unknown" ? undefined : lastTouch.get(held);
      if (held !== "unknown" && id && taxGap(held) !== 0n) await flagRefundTax(tx, orgId, orderId, INEXACT(id));
    }
  });
}

/** The refund returns money on the sale's own charge, so Stripe sees it. */
const refundsCharge = (refund: Refund, sale: Sale) => !refund.giftTransactionId && (refund.paymentIntent ?? sale.paymentIntent) === sale.paymentIntent;

/** The flag for a reversal that took a tracked sale's tax flat. */
const FLAT = (refundId: string) => `Refund ${refundId} reversed an edit's tax sale flat, at the sale's own mix, after the tax rate changed; that may not be the order's split of the goods it refunded, so Stripe's tax may differ from the order's; verify the tax at Stripe; reconciliation required`;
/** The flag for a refund after which Stripe holds another tax for a line than the order does for the units that remain on it (see `taxGap`). */
const INEXACT = (refundId: string) => `Refund ${refundId} took back another tax than the order's own split of the returned goods, because the tax rate changed after the sale, so Stripe's tax for the line and the order's differ; verify the tax at Stripe; reconciliation required`;

/** `lineLeft`: what lines hold after earlier reversals. `planned`: legs of the same refund planned before this call, not yet taken off `lineLeft`. */
function allocate(refund: Refund, sales: Sale[], credits: Credit[], lineLeft: LineLeft, planned: readonly RefundTaxLeg[] = []): RefundTaxLeg[] {
  let remaining = refund.amountMinor;
  const legs: RefundTaxLeg[] = [];
  for (const sale of sales) {
    let amount = min(remaining, sale.available);
    if (amount <= 0n) continue;
    remaining = subtractMinor(remaining, amount);
    const source = { sourceEditId: sale.sourceEditId, transaction: sale.transaction, paymentIntent: sale.paymentIntent, ...(sale.unmappable ? { needsReconciliation: true } : {}) };
    for (const credit of credits) {
      if (credit.sourceEditId !== sale.sourceEditId || credit.createdAt > refund.createdAt) continue;
      const gross = sumMinor([BigInt(credit.amountMinor), BigInt(credit.taxMinor)]);
      const previouslyAllocated = sumMinor([credit.used, ...legs.filter(l => l.creditId === credit.id).map(l => BigInt(l.amountMinor))]);
      const share = min(amount, subtractMinor(gross, previouslyAllocated));
      if (share <= 0n) continue;
      const taxAt = (n: bigint) => shareMinorRounded(n, BigInt(credit.taxMinor), gross);
      const own = subtractMinor(taxAt(sumMinor([previouslyAllocated, share])), taxAt(previouslyAllocated));
      let tax = own;
      const reference = sale.lineReference === undefined ? credit.reference : sale.lineReference;
      // A line that holds less than the edit put on it (a credit at another rate came off it) gives back the credit's own net and tax while the line
      // still holds both: Stripe refuses a reversal that takes more of either than the line has. When the share is all the line holds, it goes
      // back as the line holds it. Only when the credit's own split does not fit is the share split in the line's mix. (A unit of a several-unit line
      // goes back at its own mix, not at the mix of the whole line, which would leave the later units' tax short or over.)
      const held = sale.transaction && reference ? lineLeft.get(`${sale.transaction}|${reference}`) : undefined;
      let unknownLine = held === "unknown";
      if (held && held !== "unknown") {
        const taken = [...planned, ...legs].filter(l => l.transaction === sale.transaction).flatMap(l => l.lines ?? []).filter(l => l.reference === reference);
        const net = subtractMinor(held.net, sumMinor(taken.map(l => BigInt(l.amountMinor))));
        const lineTax = subtractMinor(held.tax, sumMinor(taken.map(l => BigInt(l.taxMinor))));
        const lineGross = sumMinor([net, lineTax]);
        if (net < 0n || lineTax < 0n || share > lineGross) unknownLine = true;
        else if (share === lineGross) tax = lineTax;
        // The unit's own tax is more than the line has left (or its own net is more than the line has): the line gives back all the tax it can and
        // the rest as net. Whether this, or the whole-line branch above, leaves Stripe and the order apart is not decided here: `takeLegs` compares them.
        else if (tax > lineTax || subtractMinor(share, tax) > net) tax = tax > lineTax ? lineTax : subtractMinor(share, net);
      }
      legs.push({ ...source, amountMinor: String(share), creditId: credit.id,
        ...(unknownLine || credit.needsReconciliation || (sale.keptByStripe && BigInt(credit.taxMinor) > 0n && !refundsCharge(refund, sale)) || (sale.transaction && !reference) ? { needsReconciliation: true } : {}),
        ...(reference ? { lines: [{ reference, amountMinor: minorAsNumber(subtractMinor(share, tax)), taxMinor: minorAsNumber(tax), ownTaxMinor: minorAsNumber(own) }] } : {}) });
      amount = subtractMinor(amount, share);
    }
    if (amount > 0n) legs.push({ ...source, amountMinor: String(amount) });
    if (!remaining) break;
  }
  return legs;
}
