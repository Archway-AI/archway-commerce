// Stripe Tax against the tax Commerce recorded for an order. The comparison is pure: the run reads the Stripe records first (`taxIdsOf`), then compares.
//
// What Commerce holds today, and so what is compared:
//  - A session Stripe computed the tax for (automatic tax): the order's tax against the session's `total_details.amount_tax`. No transaction id is
//    kept for these, so the session is all there is to read.
//  - A sale Commerce recorded itself (a gift card checkout: the tax was quoted by a calculation, `checkouts.tax_transaction_id`): the order's tax
//    against what Stripe Tax holds for that transaction.
//  - Each refund's reversal (`refunds.tax_reversal_id`) and correction (`tax_correction_id`): Stripe Tax must hold it, against the sale, for the
//    refund's amount. The tax part of a reversal is Stripe's own split of the amount, so it is not compared; the whole amount and the sale it names are, but only
//    for a flat refund (`TaxRefund.flat`): a refund of order lines, or of an order that was refunded to a gift card too, is reversed in a split this comparison
//    cannot model until the tax lane (#39) joins, so for those the reversal is only required to exist.
//  - A refund that went through on a recorded sale and has no reversal booked, after the sweep (src/checkout/tax-sale.ts) had its chance: Stripe Tax still
//    holds tax that was paid back.
// Stripe lists no tax transactions, so a reversal made at Stripe that Commerce does not know cannot be found from here; that gap is named in docs/reconcile.md.
import { negateMinor } from "../money/money.ts";
import { figures } from "./findings.ts";
import type { Difference } from "../checkout/reconcile.ts";
import type { TaxTransactionRecord } from "../checkout/stripe.ts";

/** A refund Stripe Tax is owed a reversal of is given this long to be booked: the sweep runs every 15 minutes and a refund event books its own best effort. */
export const TAX_GRACE_MS = 60 * 60 * 1000;

export type TaxRefund = { id: string; stripeRefundId: string | null; amountMinor: bigint; status: "pending" | "succeeded" | "failed"; taxReversalId: string | null; taxCorrectionId: string | null; createdAt: Date;
  /**
   * The refund is one flat amount paid to Stripe alone: no order lines, and no gift card leg on the order. Stripe Tax's reversal is that amount only for such a
   * refund. For any other the tax is split a way this comparison cannot model (until the tax lane's, #39), so the reversal's amount is not compared.
   */
  flat: boolean };

export type TaxLegs = {
  order: { number: number; currency: string; taxMinor: bigint; capturedMinor: bigint; edited: boolean };
  /** The checkout the order came from: how its tax was made, and the sale transaction Commerce recorded for it. Null for an order made another way (a draft, an import). */
  checkout: { taxMode: "none" | "stripe_tax"; taxCalculationId: string | null; taxTransactionId: string | null } | null;
  /** What Stripe says its own session computed, when the order's session was read and had automatic tax on. */
  session: { id: string; automaticTax: boolean; amountTax: bigint } | null;
  refunds: TaxRefund[];
};

/** The Stripe Tax transactions to read for an order: the sale, its reversals and its corrections. */
export function taxIdsOf(legs: TaxLegs): string[] {
  const sale = legs.checkout?.taxTransactionId;
  return sale ? [sale, ...legs.refunds.flatMap((r) => [r.taxReversalId, r.taxCorrectionId].filter((id): id is string => id !== null))] : [];
}

/** `records` has an entry for each id of `taxIdsOf`: the record, or null when Stripe Tax holds none. */
export function compareTax(legs: TaxLegs, records: ReadonlyMap<string, TaxTransactionRecord | null>, now: Date): Difference[] {
  const found: Difference[] = [];
  const { order, checkout } = legs;
  const label = `order #${order.number}`;
  // An edit can change the tax after the sale: the sale's figures are not the order's then, and edits are not compared here.
  const sale = checkout?.taxTransactionId ?? null;

  if (legs.session?.automaticTax && checkout?.taxMode === "stripe_tax" && !checkout.taxCalculationId && !order.edited && legs.session.amountTax !== order.taxMinor) {
    found.push({ kind: "tax", ref: `${label} / ${legs.session.id}`, detail: `order records tax ${order.taxMinor}, Stripe Tax computed ${legs.session.amountTax} for the session`,
      finding: figures(order, { kind: "tax_differs", subjectRef: legs.session.id, commerceMinor: order.taxMinor, stripeMinor: legs.session.amountTax }) });
  }

  if (checkout?.taxCalculationId && !sale && order.taxMinor > 0n && order.capturedMinor > 0n) {
    found.push({ kind: "tax", ref: label, detail: `a tax of ${order.taxMinor} was quoted and paid, and no tax transaction is recorded at Stripe`,
      finding: figures(order, { kind: "tax_sale_not_recorded", subjectRef: "", commerceMinor: order.taxMinor }) });
  }
  if (!sale) return found;

  const saleRecord = records.get(sale);
  if (saleRecord === null || saleRecord === undefined) {
    found.push({ kind: "tax", ref: `${label} / ${sale}`, detail: `Stripe Tax has no transaction ${sale}`, finding: figures(order, { kind: "tax_sale_missing_at_stripe", subjectRef: sale, commerceMinor: order.taxMinor }) });
  } else if (!order.edited && saleRecord.taxMinor !== order.taxMinor) {
    found.push({ kind: "tax", ref: `${label} / ${sale}`, detail: `order records tax ${order.taxMinor}, Stripe Tax holds ${saleRecord.taxMinor}`,
      finding: figures(order, { kind: "tax_differs", subjectRef: sale, commerceMinor: order.taxMinor, stripeMinor: saleRecord.taxMinor }) });
  }

  for (const refund of legs.refunds) {
    const ref = refund.stripeRefundId ?? refund.id;
    if (refund.taxReversalId) {
      const record = records.get(refund.taxReversalId);
      if (!record) found.push({ kind: "tax", ref: `${label} / ${refund.taxReversalId}`, detail: `Stripe Tax has no reversal ${refund.taxReversalId} of refund ${ref}`,
        finding: figures(order, { kind: "tax_reversal_missing_at_stripe", subjectRef: refund.taxReversalId, commerceMinor: refund.amountMinor, commerceStatus: "reversal" }) });
      else if (refund.flat && (record.type !== "reversal" || record.originalTransaction !== sale || negateMinor(record.grossMinor) !== refund.amountMinor)) {
        found.push({ kind: "tax", ref: `${label} / ${refund.taxReversalId}`, detail: `the reversal of refund ${ref} is ${refund.amountMinor} of ${sale}, Stripe Tax holds ${negateMinor(record.grossMinor)} of ${record.originalTransaction ?? "no sale"}`,
          finding: figures(order, { kind: "tax_reversal_differs", subjectRef: refund.taxReversalId, commerceMinor: refund.amountMinor, stripeMinor: negateMinor(record.grossMinor) }) });
      }
    } else if (refund.status === "succeeded" && refund.amountMinor !== 0n && now.getTime() - refund.createdAt.getTime() > TAX_GRACE_MS) {
      found.push({ kind: "tax", ref: `${label} / ${ref}`, detail: `refund ${ref} of ${refund.amountMinor} went through and no tax reversal is booked`,
        finding: figures(order, { kind: "tax_reversal_not_booked", subjectRef: ref, commerceMinor: refund.amountMinor }) });
    }
    if (refund.taxCorrectionId) {
      const record = records.get(refund.taxCorrectionId);
      if (!record) found.push({ kind: "tax", ref: `${label} / ${refund.taxCorrectionId}`, detail: `Stripe Tax has no correction ${refund.taxCorrectionId} of refund ${ref}`,
        finding: figures(order, { kind: "tax_reversal_missing_at_stripe", subjectRef: refund.taxCorrectionId, commerceMinor: refund.amountMinor, commerceStatus: "correction" }) });
      else if (refund.flat && (record.type !== "transaction" || record.grossMinor !== refund.amountMinor)) {
        found.push({ kind: "tax", ref: `${label} / ${refund.taxCorrectionId}`, detail: `the correction of refund ${ref} is ${refund.amountMinor}, Stripe Tax holds ${record.grossMinor}`,
          finding: figures(order, { kind: "tax_reversal_differs", subjectRef: refund.taxCorrectionId, commerceMinor: refund.amountMinor, stripeMinor: record.grossMinor }) });
      }
    }
  }
  return found;
}
