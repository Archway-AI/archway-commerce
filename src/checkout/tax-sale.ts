// Standalone tax quotes need a sale after settlement and a credit for each refund leg.
// Provider calls run outside the payment transaction. The sweep reuses the same keys.
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { withTx, type Db } from "../db/client.ts";
import { checkouts, orders, orderLines, paymentAccounts, paymentTransactions, refunds, refundLines, type RefundTaxLeg } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { draftOrderIdOf } from "../orders/draft-payment.ts";
import { editIdOf } from "../orders/edit-balance.ts";
import { settleOrderEditTaxes } from "../orders/edit-tax.ts";
import { orderOfPaymentIntent } from "../orders/payment-intents.ts";
import { reconcileTaxSplitFlag } from "../orders/tax-split-flag.ts";
import { flagRefundTax, NOT_RECORDED, reserveRefundTax } from "./refund-tax-plan.ts";
import { checkoutIdOf, paymentIntentOf } from "./orders.ts";
import type { RefundObject, SessionLike } from "./orders.ts";
import { refusedByStripe, STRIPE_CLIENT_CALL, TaxReconciliationError } from "./stripe.ts";
import type { StripeEvent, StripePort, TaxReversalLine, TaxReversalResult } from "./stripe.ts";
import { clientForSale, engineOf, taxColumns, taxOperation, type TaxClient, type TaxContext } from "../tax/operations.ts";
import type { TaxCreditLine, TaxProviderId, TaxReceipt } from "../tax/port.ts";
import { addressOf, type TaxQuoteInput } from "../tax/quote.ts";
import type { SnapshotLine } from "./start.ts";
import { minorAsNumber, multiplyMinor, numberAsMinor, shareMinorRounded, sumMinor, subtractMinor } from "../money/money.ts";
import { mergeByReference, rebuildForInclusiveQuote } from "../money/tax-inclusive.ts";
import { TAX_SPLIT_FLAG } from "../money/tax-split.ts";
import { nonTaxableVariantIds, productTaxCodes, taxLineFields } from "../tax/product-tax-code.ts";

/** Stateless engines need the original taxable lines again after a restart.
 * Read the checkout snapshot (or the original, pre-edit lines of a draft).
 * Keep addresses out of tax operation receipts and idempotency keys. */
async function saleQuote({ db, orgId, taxProvider }: TaxContext, orderId: string, client: TaxClient): Promise<TaxQuoteInput | undefined> {
  if (taxProvider !== "avalara" && taxProvider !== "anrok") return;
  const [sale] = await db.select({
    checkout: checkouts.id, snapshot: checkouts.taxQuoteSnapshotId, lines: checkouts.lines, date: checkouts.createdAt,
    delivery: checkouts.giftDeliveryAddress, shipping: orders.shippingAddress, billing: orders.billingAddress,
    currency: orders.currency, created: orders.createdAt, live: paymentAccounts.live, shippingMinor: orders.shippingMinor, shippingTaxMinor: orders.shippingTaxMinor, inclusive: orders.taxesIncluded,
  }).from(orders).leftJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .leftJoin(paymentAccounts, and(eq(paymentAccounts.orgId, orders.orgId), eq(paymentAccounts.id, orders.providerAccountId)))
    .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  // Legacy unrouted sales have no proven live payment account.
  if (!("commitSaleTax" in client) || client.live !== (sale.live ?? false)) {
    throw new TaxReconciliationError("Tax and payment environment mismatch");
  }
  const address = addressOf(sale.delivery) ?? addressOf(sale.shipping) ?? addressOf(sale.billing);
  if (!address) throw new TaxReconciliationError("Sale tax address is unavailable");
  // Stored-Net Rebuild Rule (a): a tax-included order stores its rows and shipping net, and the provider calculated on the gross. A snapshot's
  // lines are the gross the cart showed; stored rows and shipping are rebuilt gross. An exclusive order sends what it always sent.
  if (sale.inclusive && sale.shippingMinor !== 0n && sale.shippingTaxMinor === null) throw new TaxReconciliationError("Sale shipping tax is unavailable");
  const stored = { taxesIncluded: sale.inclusive, shippingMinor: sale.shippingMinor, shippingTaxMinor: sale.shippingTaxMinor ?? 0n };
  const snapshot = sale.lines as SnapshotLine[] | null;
  const lines = snapshot?.length ? snapshot.map(line => ({
    reference: line.lineId, quantity: line.quantity,
    amountMinor: subtractMinor(multiplyMinor(BigInt(line.unitMinor), BigInt(line.quantity)), BigInt(line.discountMinor)), ...taxLineFields(line),
  })) : await storedSaleLines(db, orgId, orderId, stored);
  return {
    scope: sale.snapshot ?? sale.checkout ?? orderId, currency: sale.currency, lines, shippingMinor: rebuildForInclusiveQuote({ ...stored, lines: [] }).shippingMinor,
    address,
    taxDate: Math.floor((sale.date ?? sale.created).getTime() / 1000), exempt: false, inclusive: sale.inclusive,
  };
}

/** The sale's own stored rows (no edit or return added them), as the provider saw them: one line per tax reference. */
async function storedSaleLines(db: Db, orgId: string, orderId: string, stored: { taxesIncluded: boolean; shippingMinor: bigint; shippingTaxMinor: bigint }) {
  const rows = (await db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, orderId),
    isNull(orderLines.addedByEditId), isNull(orderLines.addedByReturnId))).orderBy(orderLines.id)).map(line => {
      if (!line.taxReference) throw new TaxReconciliationError("Sale is missing a tax line reference");
      return { ...line, taxReference: line.taxReference };
    });
  const { lineAmountsMinor } = rebuildForInclusiveQuote({ ...stored, lines: rows });
  const [codes, nonTaxable] = await Promise.all([
    productTaxCodes(db, orgId, rows.map(line => line.productId)),
    nonTaxableVariantIds(db, orgId, rows.map(line => line.variantId)),
  ]);
  const sent = rows.map((line, i) => ({
    reference: line.taxReference, quantity: line.quantity, amountMinor: lineAmountsMinor[i],
    ...taxLineFields({ taxable: line.variantId ? !nonTaxable.has(line.variantId) : true, taxCode: line.productId ? codes.get(line.productId) : null }),
  }));
  return stored.taxesIncluded ? mergeByReference(sent, line => line.reference, ["quantity", "amountMinor"]) : sent;
}

export async function commitSale(client: TaxClient, context: TaxContext, orderId: string, calculation: string, snapshotId: string, currency: string, taxMinor: bigint) {
  const request = { key: `tax-sale-${orderId}`, orderId, calculationId: calculation === snapshotId ? null : calculation, snapshotId };
  // Include the reconstructed inputs in the digest. If an order changes while an
  // outcome is unknown, never adjust the remote invoice under its original key.
  const quote = await saleQuote(context, orderId, client);
  const invoice = quote ? { ...request, quote, taxMinor } : request;
  const receipt = await taxOperation(context, client, "commit", invoice, currency, async recovering => {
    if ("commitSaleTax" in client) return client.commitSaleTax({ ...invoice, recovering }, STRIPE_CLIENT_CALL);
    const { id } = await client.recordTax(calculation, orderId, STRIPE_CLIENT_CALL);
    return { ok: true, value: { transactionId: id, taxMinor } };
  });
  if (!receipt.transactionId || receipt.taxMinor !== taxMinor) throw new TaxReconciliationError("Tax receipt does not match the sale");
  return receipt.transactionId;
}

/** Records the sale's tax transaction once the order has taken money, then reverses what was refunded before it could be recorded. Throws when Stripe or the write fails. */
export async function recordSaleTax(db: Db, stripe: TaxClient, orgId: string, checkoutId: string): Promise<void> {
  const [sale] = await db.select({ orderId: orders.id, calculation: checkouts.taxCalculationId, currency: orders.currency,
    taxMinor: orders.taxMinor, taxProvider: checkouts.taxProvider, taxAccountId: checkouts.taxAccountId }).from(checkouts)
    .innerJoin(orders, and(eq(orders.orgId, checkouts.orgId), eq(orders.checkoutId, checkouts.id)))
    .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId), isNull(checkouts.taxTransactionId), gt(orders.capturedMinor, 0n), ne(orders.financialStatus, "authorized")));
  if (!sale?.calculation) return;
  const client = clientForSale(stripe, sale.taxProvider);
  if (!client) return;
  const tax = await commitSale(client, { db, orgId, ...taxColumns(sale) }, sale.orderId, sale.calculation, checkoutId, sale.currency, sale.taxMinor);
  await db.update(checkouts).set({ taxTransactionId: tax }).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)));
  await reverseRefundTax(db, stripe, orgId, sale.orderId);
}

/**
 * Records the tax transaction of an order that did not come from a checkout (a draft order), once it has taken money: its calculation is the draft's.
 * The same steps as a checkout's sale, kept on the order itself (db/0724). An order with no calculation (tax off, exempt) has nothing to record.
 */
export async function recordOrderSaleTax(db: Db, stripe: TaxClient, orgId: string, orderId: string): Promise<void> {
  const [sale] = await db.select({ calculation: orders.taxCalculationId, currency: orders.currency, taxMinor: orders.taxMinor,
    taxProvider: orders.taxProvider, taxAccountId: orders.taxAccountId }).from(orders)
    .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId), isNotNull(orders.taxCalculationId), isNull(orders.taxTransactionId), gt(orders.capturedMinor, 0n), ne(orders.financialStatus, "authorized")));
  if (!sale?.calculation) return;
  const client = clientForSale(stripe, sale.taxProvider);
  if (!client) return;
  const tax = await commitSale(client, { db, orgId, ...taxColumns(sale) }, orderId, sale.calculation, orderId, sale.currency, sale.taxMinor);
  await db.update(orders).set({ taxTransactionId: tax }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId), isNull(orders.taxTransactionId)));
  await reverseRefundTax(db, stripe, orgId, orderId);
}

/** A refund row still owed a reversal. */
const reversible = () => and(eq(refunds.status, "succeeded"), ne(refunds.amountMinor, 0n), or(isNull(refunds.taxReversalId),
  and(eq(refunds.taxReversalId, NOT_RECORDED), isNull(refunds.taxReversalLegs))));

/** A refund that was reversed and then failed (the bank returned it): the order has the money back, so the reversed tax is owed back too (REV-03). */
const returned = () => and(eq(refunds.status, "failed"), isNotNull(refunds.taxReversalId), isNull(refunds.taxCorrectionId), ne(refunds.amountMinor, 0n));

/** Complete the frozen refund legs. Retries and concurrent sweeps send the same Stripe keys and amounts. */
export async function reverseRefundTax(db: Db, stripe: TaxClient, orgId: string, orderId: string): Promise<void> {
  try {
    await settleRefundTax(db, stripe, orgId, orderId);
  } catch (error) {
    if (error instanceof TaxReconciliationError) {
      await withTx(db, tx => flagRefundTax(tx, orgId, orderId, error.message));
    }
    throw error;
  }
}

async function creditLines(db: Db, refund: typeof refunds.$inferSelect, leg: RefundTaxLeg): Promise<TaxCreditLine[]> {
  if (leg.lines?.length) return leg.lines.map(line => ({
    lineId: line.reference, netMinor: BigInt(line.amountMinor), taxMinor: BigInt(line.taxMinor), ownTaxMinor: BigInt(line.ownTaxMinor ?? line.taxMinor),
  }));
  const missing = new TaxReconciliationError(`Refund ${refund.id} has no matching tax line split`);
  if (BigInt(leg.amountMinor) !== refund.amountMinor) throw missing;
  const rows = await db.select({ reference: orderLines.taxReference, net: refundLines.amountMinor, tax: refundLines.taxMinor })
    .from(refundLines).innerJoin(orderLines, and(eq(orderLines.orgId, refundLines.orgId), eq(orderLines.id, refundLines.orderLineId)))
    .where(and(eq(refundLines.orgId, refund.orgId), eq(refundLines.refundId, refund.id))).orderBy(orderLines.id);
  const lines = mergeByReference(rows.map(({ reference, net, tax }) => {
    if (!reference) throw missing;
    return { lineId: reference, netMinor: net, taxMinor: tax, ownTaxMinor: tax };
  }), line => line.lineId, ["netMinor", "taxMinor", "ownTaxMinor"]);
  const shippingTax = subtractMinor(refund.taxMinor, sumMinor(lines.map(line => line.taxMinor)));
  if (shippingTax < 0n) throw missing;
  if (refund.shippingMinor) lines.push({ lineId: "shipping", netMinor: refund.shippingMinor, taxMinor: shippingTax, ownTaxMinor: shippingTax });
  if (sumMinor(lines.flatMap(line => [line.netMinor, line.taxMinor])) !== refund.amountMinor) throw missing;
  return lines;
}

/** Line-level Stripe reversal splits when the refund (or its split-tender request group) names order lines with tax references; avoids flat-amount tax proration across non-taxable items. */
async function stripeReversalLines(db: Db, refund: typeof refunds.$inferSelect, leg: RefundTaxLeg) {
  if (leg.lines?.length) return leg.lines.map(({ reference, amountMinor, taxMinor }) => ({ reference, amountMinor, taxMinor }));
  if (BigInt(leg.amountMinor) !== refund.amountMinor || refund.shippingMinor !== 0n) return undefined;
  const rows = await db.select({ reference: orderLines.taxReference, net: refundLines.amountMinor, tax: refundLines.taxMinor })
    .from(refundLines).innerJoin(orderLines, and(eq(orderLines.orgId, refundLines.orgId), eq(orderLines.id, refundLines.orderLineId)))
    .where(and(eq(refundLines.orgId, refund.orgId), eq(refundLines.refundId, refund.id))).orderBy(orderLines.id);
  if (rows.length && rows.every(r => !!r.reference)) {
    const merged = mergeByReference(rows.map(({ reference, net, tax }) => ({ reference: reference!, net, tax })), line => line.reference, ["net", "tax"]);
    if (sumMinor(merged.flatMap(line => [line.net, line.tax])) === refund.amountMinor) {
      return merged.map(({ reference, net, tax }) => ({ reference, amountMinor: minorAsNumber(net), taxMinor: minorAsNumber(tax) }));
    }
  }
  // Split-tender refund (e.g. gift card + Stripe from one refund request): cm__refund_lines sits on one sibling row.
  let requestId: string | null = refund.id;
  if (refund.giftTransactionId) {
    const [pt] = await db.select({ eventId: paymentTransactions.providerEventId }).from(paymentTransactions)
      .where(and(eq(paymentTransactions.orgId, refund.orgId), eq(paymentTransactions.id, refund.giftTransactionId)));
    requestId = pt?.eventId ?? null;
  }
  if (!requestId) return undefined;
  const groupTxIds = (await db.select({ id: paymentTransactions.id }).from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, refund.orgId), eq(paymentTransactions.orderId, refund.orderId), eq(paymentTransactions.providerEventId, requestId))))
    .map(r => r.id);
  const siblings = await db.select().from(refunds).where(and(
    eq(refunds.orgId, refund.orgId), eq(refunds.orderId, refund.orderId), ne(refunds.status, "failed"),
    groupTxIds.length ? or(eq(refunds.id, requestId), inArray(refunds.giftTransactionId, groupTxIds)) : eq(refunds.id, requestId),
  )).orderBy(asc(refunds.createdAt), asc(refunds.id));
  if (siblings.length <= 1 || siblings.some(s => s.shippingMinor !== 0n)) return undefined;
  const groupRows = await db.select({ reference: orderLines.taxReference, net: refundLines.amountMinor, tax: refundLines.taxMinor })
    .from(refundLines).innerJoin(orderLines, and(eq(orderLines.orgId, refundLines.orgId), eq(orderLines.id, refundLines.orderLineId)))
    .where(and(eq(refundLines.orgId, refund.orgId), inArray(refundLines.refundId, siblings.map(s => s.id)))).orderBy(orderLines.id);
  if (!groupRows.length || groupRows.some(r => !r.reference)) return undefined;
  const pool = mergeByReference(groupRows.map(({ reference, net, tax }) => ({ reference: reference!, net, tax })), line => line.reference, ["net", "tax"])
    .map(line => ({ ...line }));
  if (sumMinor(pool.flatMap(l => [l.net, l.tax])) !== sumMinor(siblings.map(s => s.amountMinor)) ||
      sumMinor(pool.map(l => l.tax)) !== sumMinor(siblings.map(s => s.taxMinor))) return undefined;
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

export type ReconciledStripeReversal = {
  transactionId: string;
  taxMinor: bigint;
  lines?: TaxReversalLine[];
  shippingTaxMinor?: bigint;
  lineTaxes?: Record<string, bigint>;
  providerBreakdownVerified: boolean;
  needsReconciliation: boolean;
  discrepancy?: string;
};

function reversalLineTotalsByRef(lines: readonly TaxReversalLine[]): Map<string, { net: bigint; tax: bigint }> {
  const out = new Map<string, { net: bigint; tax: bigint }>();
  for (const line of lines) {
    if (!Number.isSafeInteger(line.amountMinor) || !Number.isSafeInteger(line.taxMinor)) {
      throw new TaxReconciliationError(`Stripe Tax reversal line ${line.reference} has non-integer amounts`);
    }
    const net = numberAsMinor(line.amountMinor);
    const tax = numberAsMinor(line.taxMinor);
    const prev = out.get(line.reference);
    out.set(line.reference, prev
      ? { net: sumMinor([prev.net, net]), tax: sumMinor([prev.tax, tax]) }
      : { net, tax });
  }
  return out;
}

function reversalLinesMatch(expected: readonly TaxReversalLine[], actual: readonly TaxReversalLine[]): boolean {
  const exp = reversalLineTotalsByRef(expected);
  const act = reversalLineTotalsByRef(actual);
  if (exp.size !== act.size) return false;
  for (const [ref, want] of exp) {
    const got = act.get(ref);
    if (!got || got.net !== want.net || got.tax !== want.tax) return false;
  }
  return true;
}

type ReversalTaxReceipt = TaxReceipt & {
  providerBreakdownVerified?: boolean;
  lines?: Array<{ reference: string; amountMinor: number | bigint; taxMinor: number | bigint }>;
  discrepancy?: string;
  flatReversal?: boolean;
};

type StoredRefundTaxLeg = RefundTaxLeg & {
  providerBreakdownVerified?: boolean;
  providerTaxMinor?: string;
  flatReversal?: boolean;
};

function normalizeReceiptLines(raw: ReversalTaxReceipt["lines"]): TaxReversalLine[] | undefined {
  if (!raw) return undefined;
  return raw.map((line) => ({
    reference: line.reference,
    amountMinor: typeof line.amountMinor === "bigint" ? minorAsNumber(line.amountMinor) : line.amountMinor,
    taxMinor: typeof line.taxMinor === "bigint" ? minorAsNumber(line.taxMinor) : line.taxMinor,
  }));
}

/**
 * Reconciles a Stripe Tax reversal response against locally expected reversal amounts.
 * Prefers provider-returned line_items / shipping_cost / taxMinor whenever present and flags any discrepancy honestly;
 * falls back to local expectations only with `providerBreakdownVerified: false` when a minimal stub omits breakdown fields.
 */
export function reconcileStripeReversalResponse(
  reversed: TaxReversalResult,
  expected: { lines?: readonly TaxReversalLine[]; taxMinor?: bigint },
): ReconciledStripeReversal {
  const hasBreakdown = reversed.providerBreakdownVerified === true
    || reversed.lines !== undefined
    || reversed.shippingTaxMinor !== undefined
    || reversed.taxMinor !== undefined;
  if (!hasBreakdown) {
    return {
      transactionId: reversed.id,
      taxMinor: expected.taxMinor ?? 0n,
      ...(expected.lines ? { lines: expected.lines.map((line) => ({ ...line })) } : {}),
      providerBreakdownVerified: false,
      needsReconciliation: false,
    };
  }
  const providerLines = reversed.lines ? reversed.lines.map((line) => ({ ...line })) : undefined;
  const shippingTaxMinor = reversed.shippingTaxMinor !== undefined ? numberAsMinor(reversed.shippingTaxMinor) : undefined;
  const providerTaxMinor = reversed.taxMinor !== undefined
    ? numberAsMinor(reversed.taxMinor)
    : sumMinor([
      ...(providerLines ?? []).map((line) => numberAsMinor(line.taxMinor)),
      ...(shippingTaxMinor !== undefined ? [shippingTaxMinor] : []),
    ]);
  const lineTaxes: Record<string, bigint> = {};
  if (providerLines?.length) {
    for (const [ref, totals] of reversalLineTotalsByRef(providerLines)) lineTaxes[ref] = totals.tax;
  }
  if (shippingTaxMinor !== undefined && shippingTaxMinor !== 0n) {
    lineTaxes.shipping = shippingTaxMinor;
  }
  const totalMismatch = expected.taxMinor !== undefined && providerTaxMinor !== expected.taxMinor;
  const perLineMismatch = Boolean(expected.lines?.length && (!providerLines || !reversalLinesMatch(expected.lines, providerLines)));
  const needsReconciliation = totalMismatch || perLineMismatch;
  const discrepancy = needsReconciliation
    ? `Stripe Tax reversal ${reversed.id} returned ${providerTaxMinor} tax${expected.taxMinor !== undefined ? ` (expected ${expected.taxMinor})` : ""}${perLineMismatch ? " with mismatched per-line breakdown" : ""}; reconciliation required`
    : undefined;
  return {
    transactionId: reversed.id,
    taxMinor: providerTaxMinor,
    ...(providerLines !== undefined ? { lines: providerLines } : {}),
    ...(shippingTaxMinor !== undefined ? { shippingTaxMinor } : {}),
    ...(Object.keys(lineTaxes).length ? { lineTaxes } : {}),
    providerBreakdownVerified: true,
    needsReconciliation,
    ...(discrepancy ? { discrepancy } : {}),
  };
}

function withPreservedOwnTax(
  providerLines: readonly TaxReversalLine[],
  existingLines: RefundTaxLeg["lines"],
): NonNullable<RefundTaxLeg["lines"]> {
  const ownByRef = new Map<string, number>();
  for (const line of existingLines ?? []) {
    if (line.ownTaxMinor !== undefined) ownByRef.set(line.reference, line.ownTaxMinor);
  }
  return providerLines.map((line) => {
    const ownTaxMinor = ownByRef.get(line.reference);
    return ownTaxMinor !== undefined ? { ...line, ownTaxMinor } : { ...line };
  });
}

async function settleRefundTax(db: Db, current: TaxClient, orgId: string, orderId: string): Promise<void> {
  await reserveRefundTax(db, orgId, orderId);
  const plan = and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderId), isNotNull(refunds.taxReversalLegs));
  const due = await db.select().from(refunds).where(and(plan, isNull(refunds.taxReversalId))).orderBy(refunds.createdAt, refunds.id);
  const [sale] = await db.select({ currency: orders.currency, taxProvider: orders.taxProvider, taxAccountId: orders.taxAccountId })
    .from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  const stripe = sale && clientForSale(current, sale.taxProvider);
  if (!stripe) return;
  let quote: TaxQuoteInput | undefined;
  for (const refund of due) {
    if (refund.taxAccountId && (refund.taxAccountId !== sale.taxAccountId || refund.taxProvider !== sale.taxProvider)) {
      throw new TaxReconciliationError("Refund tax route does not match the sale");
    }
    let last = NOT_RECORDED;
    const legs = refund.taxReversalLegs! as StoredRefundTaxLeg[];
    for (const [index, leg] of legs.entries()) {
      if (!leg.transaction || leg.needsReconciliation) continue;
      if (leg.reversalId) { last = leg.reversalId; continue; }
      const suffix = index ? `-${index}` : "";
      const key = `tax-reversal-${refund.id}${suffix}`;
      let reversal: { id: string };
      try {
        const transactionId = leg.transaction;
        const request = { key, transactionId, refundId: refund.id + suffix, currency: sale.currency,
          lines: "commitSaleTax" in stripe ? await creditLines(db, refund, leg) : [] };
        const context = { db, orgId, ...taxColumns(sale) };
        quote ??= await saleQuote(context, orderId, stripe);
        const credit = quote ? { ...request, quote } : request;
        const receipt = await taxOperation<ReversalTaxReceipt>(context, stripe, "reverse", { ...credit, gross: leg.amountMinor }, sale.currency, async recovering => {
          if ("commitSaleTax" in stripe) return stripe.reverseTax({
            ...credit, recovering, refundDate: Math.floor(refund.createdAt.getTime() / 1000),
          }, STRIPE_CLIENT_CALL);
          const reversalLines = await stripeReversalLines(db, refund, leg);
          const expectedTaxMinor = reversalLines
            ? sumMinor(reversalLines.map(l => numberAsMinor(l.taxMinor)))
            : legs.length === 1
              ? refund.taxMinor
              : undefined;
          const reversed = await stripe.reverseTax(transactionId, minorAsNumber(leg.amountMinor), `refund-${request.refundId}`, key, STRIPE_CLIENT_CALL, reversalLines);
          const reconciled = reconcileStripeReversalResponse(reversed, {
            lines: reversalLines,
            ...(expectedTaxMinor !== undefined ? { taxMinor: expectedTaxMinor } : {}),
          });
          return {
            ok: true,
            value: {
              transactionId: reconciled.transactionId,
              taxMinor: reconciled.taxMinor,
              ...(reconciled.lineTaxes ? { lineTaxes: reconciled.lineTaxes } : {}),
              ...(reconciled.lines !== undefined ? { lines: reconciled.lines } : {}),
              providerBreakdownVerified: reconciled.providerBreakdownVerified,
              ...(expectedTaxMinor === undefined ? { flatReversal: true } : {}),
              ...(reconciled.needsReconciliation ? { needsReconciliation: true } : {}),
              ...(reconciled.discrepancy ? { discrepancy: reconciled.discrepancy } : {}),
            },
          };
        });
        const receiptLines = normalizeReceiptLines(receipt.lines);
        if (receipt.providerBreakdownVerified !== undefined) {
          leg.providerBreakdownVerified = receipt.providerBreakdownVerified;
        }
        if (receipt.flatReversal) {
          leg.flatReversal = true;
        }
        if (receipt.providerBreakdownVerified === true) {
          leg.providerTaxMinor = String(receipt.taxMinor);
          if (receiptLines) {
            leg.lines = withPreservedOwnTax(receiptLines, leg.lines);
          }
        }
        const rounded = sale.taxProvider === "anrok" && receipt.lineTaxes;
        if (!receipt.transactionId || receipt.needsReconciliation ||
            (!rounded && request.lines.length && receipt.taxMinor !== sumMinor(request.lines.map(line => line.taxMinor)))) {
          const reason = receipt.discrepancy ?? "Tax reversal receipt does not match the refund";
          if (receipt.transactionId && receipt.providerBreakdownVerified === true) {
            leg.reversalId = receipt.transactionId;
            leg.needsReconciliation = true;
            await withTx(db, async tx => {
              await tx.select({ id: orders.id }).from(orders)
                .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
              await tx.update(refunds).set({
                taxReversalLegs: sql`jsonb_set(${refunds.taxReversalLegs}, array[${String(index)}::text], ${JSON.stringify(leg)}::jsonb)`,
              }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), isNull(refunds.taxReversalId)));
              await flagRefundTax(tx, orgId, orderId, reason);
            });
          }
          throw new TaxReconciliationError(reason);
        }
        reversal = { id: receipt.transactionId };
      } catch (error) {
        // Stripe said no outright: sending it again gets the same answer. The leg is left for a person, and the order says so. An outage or an
        // unknown outcome is thrown, and the next sweep sends the same key again.
        if (!refusedByStripe(error)) throw error;
        leg.needsReconciliation = true;
        await withTx(db, async tx => {
          await tx.select({ id: orders.id }).from(orders)
            .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
          await tx.update(refunds).set({ taxReversalLegs: sql`jsonb_set(${refunds.taxReversalLegs}, array[${String(index)}::text, 'needsReconciliation'], 'true'::jsonb)` })
            .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), isNull(refunds.taxReversalId)));
          await flagRefundTax(tx, orgId, orderId, `Stripe refused the tax reversal of refund ${refund.id}; reconciliation required`);
        });
        continue;
      }
      leg.reversalId = reversal.id;
      last = reversal.id;
      await db.update(refunds).set({
        taxReversalLegs: sql`jsonb_set(${refunds.taxReversalLegs}, array[${String(index)}::text], ${JSON.stringify(leg)}::jsonb)`,
      }).where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), isNull(refunds.taxReversalId)));
    }
    if (!("commitSaleTax" in stripe) && legs.length > 1) {
      const activeLegs = legs.filter(l => Boolean(l.transaction) && l.transaction !== NOT_RECORDED);
      const hasFlatLeg = activeLegs.some(l => l.flatReversal === true || !l.lines?.length);
      if (
        hasFlatLeg
        && activeLegs.length > 0
        && activeLegs.every(l => !l.needsReconciliation && l.providerBreakdownVerified === true && l.providerTaxMinor !== undefined)
      ) {
        const summedProviderTax = sumMinor(activeLegs.map(l => BigInt(l.providerTaxMinor!)));
        if (summedProviderTax !== refund.taxMinor) {
          const reason = `Stripe Tax multi-leg reversal for refund ${refund.id} returned ${summedProviderTax} tax (expected ${refund.taxMinor}); reconciliation required`;
          for (const leg of activeLegs) leg.needsReconciliation = true;
          await withTx(db, async tx => {
            await tx.select({ id: orders.id }).from(orders)
              .where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
            await tx.update(refunds).set({ taxReversalLegs: legs })
              .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), isNull(refunds.taxReversalId)));
            await flagRefundTax(tx, orgId, orderId, reason);
          });
          throw new TaxReconciliationError(reason);
        }
      }
    }
    await withTx(db, async tx => {
      const [lockedOrder] = last !== NOT_RECORDED
        ? await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update")
        : [];
      await tx.update(refunds).set({ ...taxColumns(sale), taxReversalId: last, taxReversalLegs: legs, version: sql`${refunds.version} + 1` })
        .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), isNull(refunds.taxReversalId)));
      if (lockedOrder?.attentionReason?.includes(TAX_SPLIT_FLAG)) {
        await reconcileTaxSplitFlag(tx, lockedOrder);
      }
    });
  }
  const back = await db.select().from(refunds).where(and(plan, returned(), ne(refunds.taxReversalId, NOT_RECORDED))).orderBy(refunds.createdAt, refunds.id);
  for (const refund of back) {
    const legs = refund.taxReversalLegs!;
    let last: string | undefined;
    for (const [index, leg] of legs.entries()) {
      if (!leg.transaction || leg.needsReconciliation) continue;
      if (leg.correctionId) { last = leg.correctionId; continue; }
      if (!leg.reversalId) throw new TaxReconciliationError(`Refund ${refund.id} has an unidentifiable legacy tax reversal; reconciliation required`);
      const key = `tax-correction-${refund.id}${index ? `-${index}` : ""}`;
      if (!("restoreTax" in stripe) || (refund.taxProvider && refund.taxProvider !== "stripe_tax")) throw new TaxReconciliationError("Tax correction needs manual reconciliation");
      const correction = await stripe.restoreTax(leg.transaction, minorAsNumber(leg.amountMinor), key, key, STRIPE_CLIENT_CALL, leg.reversalId);
      last = leg.correctionId = correction.id;
      await db.update(refunds).set({ taxReversalLegs: sql`jsonb_set(${refunds.taxReversalLegs}, array[${String(index)}::text, 'correctionId'], to_jsonb(${last}::text))` })
        .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), isNull(refunds.taxCorrectionId)));
    }
    if (!last) throw new TaxReconciliationError(`Refund ${refund.id} has no identifiable reversal to restore; reconciliation required`);
    await db.update(refunds).set({ taxCorrectionId: last, taxReversalLegs: legs, version: sql`${refunds.version} + 1` })
      .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refund.id), isNull(refunds.taxCorrectionId)));
  }
  // A newly restored tax sale can supply a refund that was waiting for that correction.
  if (back.length) await settleRefundTax(db, stripe, orgId, orderId);
}

const REFUND_EVENTS = new Set(["charge.refunded", "refund.updated", "refund.failed", "charge.refund.updated"]);

/** What an event owes Stripe Tax once it has committed. Throws on a Stripe or write failure, so the delivery is retried (and a replay is reported failed). */
export async function afterEvent(db: Db, stripe: StripePort | undefined, orgId: string, event: StripeEvent, tax: TaxClient | undefined = stripe): Promise<void> {
  if (!stripe || !tax) return;
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object as unknown as SessionLike;
    const checkoutId = checkoutIdOf(orgId, session);
    if (checkoutId) await recordSaleTax(db, tax, orgId, checkoutId);
    // The payment of an order edit's balance: the tax inside an increase is recorded once it is paid (src/orders/edit-tax.ts).
    const editId = editIdOf(orgId, session);
    if (editId) await settleOrderEditTaxes(db, stripe, orgId, editId);
    // The payment of a draft order's link: its sale's tax is recorded.
    const draftId = draftOrderIdOf(orgId, session);
    if (draftId) {
      const [paid] = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.draftOrderId, draftId)));
      if (paid) await recordOrderSaleTax(db, tax, orgId, paid.id);
    }
  } else if (event.type === "payment_intent.succeeded") {
    const intent = event.data.object;
    if (intent.metadata?.org_id === orgId && intent.metadata.checkout_id) {
      const order = await orderOfPaymentIntent(db, orgId, intent.id);
      if (order?.checkoutId === intent.metadata.checkout_id && order.captureMethod !== "automatic") {
        await recordSaleTax(db, tax, orgId, order.checkoutId);
      }
    }
  } else if (REFUND_EVENTS.has(event.type)) {
    const intent = paymentIntentOf((event.data.object as unknown as RefundObject).payment_intent);
    if (!intent) return;
    const order = await orderOfPaymentIntent(db, orgId, intent);
    if (order) await reverseRefundTax(db, tax, orgId, order.id);
  }
}

/** Best effort for the refund that just made its own booking: the sweep of a later event or a re-run catches what this misses. */
export async function reverseAfterRefund(db: Db, stripe: TaxClient, orgId: string, orderId: string): Promise<void> {
  try { await reverseRefundTax(db, stripe, orgId, orderId); }
  catch (error) { logger.error("refund.tax_reversal_failed", error, { orgId, orderId }); }
}

/** The most sales and the most orders one sweep catches up. Picked at random among those owed, so ones Stripe keeps refusing cannot starve the rest. */
const SWEEP_LIMIT = 50;

/**
 * The durable retry for the two steps above. A webhook delivery is retried by Stripe, but a replayed event, a refund paid to gift cards alone and
 * a governed refund's own best effort have nothing that runs them again: this finds what the database says is owed and does it. Each failure is
 * logged and left for the next run. A sale's calculation is only recordable for 90 days, so older ones are not tried.
 */
export async function sweepStripeTax(
  db: Db, current: TaxClient | undefined, paymentsShop?: string, taxFor?: (id: TaxProviderId) => TaxClient | undefined,
): Promise<{ sales: number; refunds: number; failed: number }> {
  const result = { sales: 0, refunds: 0, failed: 0 };
  // Filter before the batch limit. Old Stripe sales have a null provider.
  const clients = new Map<TaxProviderId, TaxClient>();
  if (current && engineOf(current) !== "none") clients.set(engineOf(current), current);
  for (const id of ["stripe_tax", "avalara", "anrok"] as const) {
    if (clients.has(id)) continue;
    const client = taxFor?.(id);
    if (client && engineOf(client) === id) clients.set(id, client);
  }
  // An unscoped worker must never borrow process-wide REST credentials. Filter
  // before LIMIT so another tenant's pending operations cannot starve this shop.
  for (const [id, client] of clients) {
    if (id === "stripe_tax") continue;
    const owner = "commitSaleTax" in client ? client.orgId : undefined;
    if (owner === null || (!paymentsShop && !owner) || (paymentsShop && owner && owner !== paymentsShop)) clients.delete(id);
  }
  if (!clients.size) return result;
  const configured = (table: typeof orders | typeof checkouts) => or(...[...clients].map(([id, client]) => {
    if (id === "stripe_tax") return or(eq(table.taxProvider, id), isNull(table.taxProvider));
    const owner = "commitSaleTax" in client ? client.orgId : undefined;
    return and(eq(table.taxProvider, id), owner ? eq(table.orgId, owner) : undefined);
  }));
  const clientFor = (provider: TaxProviderId | null) => clients.get(provider ?? "stripe_tax")!;
  const sales = await db.select({ orgId: checkouts.orgId, checkoutId: checkouts.id, provider: checkouts.taxProvider }).from(checkouts)
    .innerJoin(orders, and(eq(orders.orgId, checkouts.orgId), eq(orders.checkoutId, checkouts.id)))
    .where(and(configured(checkouts), isNotNull(checkouts.taxCalculationId), isNull(checkouts.taxTransactionId), gt(orders.capturedMinor, 0n), ne(orders.financialStatus, "authorized"), sql`${orders.createdAt} > now() - interval '90 days'`, paymentsShop ? eq(checkouts.orgId, paymentsShop) : undefined))
    .orderBy(sql`random()`).limit(SWEEP_LIMIT);
  for (const sale of sales) {
    try { await recordSaleTax(db, clientFor(sale.provider), sale.orgId, sale.checkoutId); result.sales++; }
    catch (error) { result.failed++; logger.error("tax.sale_sweep_failed", error, { orgId: sale.orgId, checkoutId: sale.checkoutId }); }
  }
  // An order that came from a draft keeps its calculation on itself; one that took money by hand is recorded here too (no payment event says so).
  const drafts = await db.select({ orgId: orders.orgId, orderId: orders.id, provider: orders.taxProvider }).from(orders)
    .where(and(configured(orders), isNotNull(orders.taxCalculationId), isNull(orders.taxTransactionId), gt(orders.capturedMinor, 0n), ne(orders.financialStatus, "authorized"), sql`${orders.createdAt} > now() - interval '90 days'`, paymentsShop ? eq(orders.orgId, paymentsShop) : undefined))
    .orderBy(sql`random()`).limit(SWEEP_LIMIT);
  for (const sale of drafts) {
    try { await recordOrderSaleTax(db, clientFor(sale.provider), sale.orgId, sale.orderId); result.sales++; }
    catch (error) { result.failed++; logger.error("tax.order_sale_sweep_failed", error, { orgId: sale.orgId, orderId: sale.orderId }); }
  }
  const owed = await db.select({ orgId: refunds.orgId, orderId: refunds.orderId, provider: orders.taxProvider }).from(refunds)
    .innerJoin(orders, and(eq(orders.orgId, refunds.orgId), eq(orders.id, refunds.orderId)))
    .leftJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .where(and(configured(orders), or(reversible(), and(returned(), ne(refunds.taxReversalId, NOT_RECORDED)), and(eq(refunds.status, "failed"), isNotNull(refunds.taxReversalLegs), isNull(refunds.taxReversalId))),
      or(and(eq(refunds.taxReversalId, NOT_RECORDED), isNull(refunds.taxReversalLegs)), isNotNull(checkouts.taxTransactionId), isNotNull(orders.taxTransactionId),
        sql`exists (select 1 from base.cm__order_edits e where e.org_id = ${orders.orgId} and e.order_id = ${orders.id} and e.tax_recorded_minor > 0)`),
      paymentsShop ? eq(refunds.orgId, paymentsShop) : undefined)).groupBy(refunds.orgId, refunds.orderId, orders.taxProvider).orderBy(sql`random()`).limit(SWEEP_LIMIT);
  for (const order of owed) {
    try { await reverseRefundTax(db, clientFor(order.provider), order.orgId, order.orderId); result.refunds++; }
    catch (error) { result.failed++; logger.error("tax.reversal_sweep_failed", error, { orgId: order.orgId, orderId: order.orderId }); }
  }
  return result;
}
