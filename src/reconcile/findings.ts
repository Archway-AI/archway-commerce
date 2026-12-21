// What one difference between Stripe and an order is made of, and the sentence a merchant reads for it.
// The comparison (src/checkout/reconcile.ts, src/reconcile/tax.ts) says what it found as a `FindingFigures`. src/reconcile/store.ts keeps one row per
// open figure set (db/0600_reconcile_findings.sql). The sentence is written here, from the kind and the figures, when the list is read: it holds amounts,
// order numbers and Stripe ids, and never a name, an address or free text from either side, so an agent key without customer_pii may read it.
import { fromMinor } from "../money/money.ts";

/** Each kind is one way the two sides can disagree. The migration's CHECK holds the same list. */
export const FINDING_KINDS = [
  // The payment itself.
  "payment_without_order", "order_without_stripe_payment", "order_amount_differs", "order_total_differs", "captured_differs", "currency_differs",
  // Refunds, one by one and in total.
  "refund_not_in_commerce", "refund_not_at_stripe", "refund_status_differs", "refund_amount_differs", "refunded_total_differs",
  // Disputes.
  "dispute_not_in_commerce", "dispute_not_at_stripe", "dispute_differs", "dispute_loss_unbooked",
  // Stripe Tax: the sale, and the reversals of refunds.
  "tax_differs", "tax_sale_missing_at_stripe", "tax_sale_not_recorded", "tax_reversal_missing_at_stripe", "tax_reversal_differs", "tax_reversal_not_booked",
] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/**
 * What a difference says, in figures. `commerceMinor` and `stripeMinor` are minor units of `currency` (null when the kind is about a status or a
 * missing record, not an amount); `commerceStatus` and `stripeStatus` are a refund's or dispute's status, or a currency code for `currency_differs`.
 * `orderNumber` names the order the difference is on; it is absent for a Stripe record that no order owns.
 */
export type FindingFigures = {
  kind: FindingKind;
  orderNumber?: number;
  /** The Stripe object the difference is about: a session, charge, refund, dispute, invoice or tax transaction id. Empty when it names none. */
  subjectRef: string;
  /** The payment intent of a payment no order owns, when Stripe says which. Kept so a later order booking it can close the finding. */
  paymentIntent?: string | null;
  commerceMinor?: bigint | null;
  stripeMinor?: bigint | null;
  commerceStatus?: string | null;
  stripeStatus?: string | null;
  currency?: string | null;
};

/** The columns' CHECKs allow letters, underscores and spaces; a status from Stripe that holds anything else is kept as far as it fits. */
export const statusWord = (status: string | null | undefined): string | null => (status ? status.replace(/[^A-Za-z_ ]/g, "_").slice(0, 40) : null);
export const refWord = (ref: string | null | undefined): string => (ref ?? "").replace(/[^A-Za-z0-9_:.-]/g, "_").slice(0, 255);

export const upper = (currency: string) => currency.trim().toUpperCase();
/** The figures of a difference on `order` (none: a Stripe record no order owns). The currency is the order's unless the difference names one. */
export const figures = (order: { number: number; currency: string } | undefined, f: Omit<FindingFigures, "orderNumber" | "currency"> & { currency?: string }): FindingFigures => ({
  ...f, subjectRef: refWord(f.subjectRef), ...(f.paymentIntent ? { paymentIntent: refWord(f.paymentIntent) } : {}), ...(order ? { orderNumber: order.number } : {}), ...(f.currency || order ? { currency: upper(f.currency ?? order!.currency) } : {}),
  ...(f.commerceStatus === undefined ? {} : { commerceStatus: statusWord(f.commerceStatus) }), ...(f.stripeStatus === undefined ? {} : { stripeStatus: statusWord(f.stripeStatus) }),
});

/** One finding's identity among the open ones of a shop: the same difference seen on the next run is the same row. */
export const identityOf = (kind: FindingKind, orderId: string | null, subjectRef: string): string => `${kind}|${orderId ?? ""}|${subjectRef}`;

/** What a stored finding holds, as the sentence needs it. */
export type FindingView = {
  kind: string; subjectRef: string; orderNumber: number | null; currency: string | null;
  commerceMinor: bigint | null; stripeMinor: bigint | null; commerceStatus: string | null; stripeStatus: string | null;
};

/**
 * The ISO currencies with three or four decimals that Commerce's money table does not hold (src/money/currencies.ts). Commerce cannot take an order in one, but
 * Stripe can hold a payment in one that no order owns, and Stripe's amount for it is in the ISO minor unit: 1500 KWD is 1.500, not 1500.
 */
const ISO_EXPONENT: Record<string, number> = { BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3, CLF: 4, UYW: 4 };

/** An amount with every decimal its currency has ("2.00", "1.500"). A currency neither table holds is shown in minor units rather than refused. */
export function amountText(minor: bigint, currency: string | null): string {
  try { return fromMinor(minor, currency ?? "USD"); } catch {
    const exponent = ISO_EXPONENT[(currency ?? "").toUpperCase()];
    if (exponent === undefined) return minor.toString();
    const text = minor.toString();
    const sign = text.startsWith("-") ? "-" : "";
    const digits = text.replace("-", "").padStart(exponent + 1, "0");
    return `${sign}${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
  }
}

const words = (s: string | null) => (s ? s.replace(/_/g, " ") : "unknown");

/** The sentence a merchant reads. Short, one idea each, the same word for the same thing: "Commerce" is this system, "Stripe" is the payment provider. */
export function describeFinding(f: FindingView): string {
  const money = (minor: bigint | null) => (minor === null ? "an unknown amount" : `${amountText(minor, f.currency)}${f.currency ? ` ${f.currency}` : ""}`);
  const order = f.orderNumber === null ? "an order" : `order #${f.orderNumber}`;
  const ref = f.subjectRef ? ` (${f.subjectRef})` : "";
  switch (f.kind) {
    case "payment_without_order": return `Stripe took a payment of ${money(f.stripeMinor)}${ref}. Commerce has no order for it.`;
    case "order_without_stripe_payment": return `Commerce has ${order}, but Stripe has no payment${ref} for it.`;
    case "order_amount_differs": return `Stripe charged ${money(f.stripeMinor)} for ${order}. Commerce recorded ${money(f.commerceMinor)}.`;
    case "order_total_differs": return `${order[0]!.toUpperCase()}${order.slice(1)} totals ${money(f.commerceMinor)} in Commerce. Stripe and the gift cards paid ${money(f.stripeMinor)}.`;
    case "captured_differs": return `Commerce shows ${money(f.commerceMinor)} paid on ${order}. Stripe captured ${money(f.stripeMinor)}${ref}.`;
    case "currency_differs": return `${order[0]!.toUpperCase()}${order.slice(1)} is in ${f.commerceStatus ?? "one currency"} in Commerce. Stripe took the payment in ${f.stripeStatus ?? "another currency"}${ref}.`;
    case "refund_not_in_commerce": return `Stripe refunded ${money(f.stripeMinor)}${ref} on ${order} (${words(f.stripeStatus)}). Commerce has no record of this refund.`;
    case "refund_not_at_stripe": return `Commerce recorded a ${words(f.commerceStatus)} refund of ${money(f.commerceMinor)}${ref} on ${order}. Stripe has no such refund.`;
    case "refund_status_differs": return `Refund${ref} on ${order} is ${words(f.commerceStatus)} in Commerce and ${words(f.stripeStatus)} at Stripe.`;
    case "refund_amount_differs": return `Refund${ref} on ${order} is ${money(f.commerceMinor)} in Commerce and ${money(f.stripeMinor)} at Stripe.`;
    case "refunded_total_differs": return `Commerce shows ${money(f.commerceMinor)} refunded on ${order}. Stripe's refunds that went through add up to ${money(f.stripeMinor)}${ref}.`;
    case "dispute_not_in_commerce": return `Stripe has a dispute${ref} of ${money(f.stripeMinor)} (${words(f.stripeStatus)}). Commerce has no record of it${f.orderNumber === null ? "" : ` on ${order}`}.`;
    case "dispute_not_at_stripe": return `Commerce has a dispute${ref} on ${order}. Stripe does not list it.`;
    case "dispute_differs": return `Dispute${ref} on ${order} is ${words(f.commerceStatus)}, ${money(f.commerceMinor)} in Commerce. Stripe says ${words(f.stripeStatus)}, ${money(f.stripeMinor)}.`;
    case "dispute_loss_unbooked": return `Lost disputes on ${order} add up to ${money(f.commerceMinor)} in Commerce. The money taken back is booked as ${money(f.stripeMinor)}.`;
    case "tax_differs": return `Commerce recorded ${money(f.commerceMinor)} tax on ${order}. Stripe Tax holds ${money(f.stripeMinor)}${ref}.`;
    case "tax_sale_missing_at_stripe": return `Commerce recorded a Stripe Tax sale${ref} for ${order}. Stripe Tax has no such sale.`;
    case "tax_sale_not_recorded": return `${order[0]!.toUpperCase()}${order.slice(1)} was paid with tax of ${money(f.commerceMinor)}, but no Stripe Tax sale is recorded for it. Stripe Tax does not hold this tax.`;
    case "tax_reversal_missing_at_stripe": return `Commerce recorded a tax reversal${ref} on ${order}. Stripe Tax has no such reversal, so it still holds the tax.`;
    case "tax_reversal_differs": return `The tax reversal${ref} on ${order} is ${money(f.commerceMinor)} in Commerce. Stripe Tax has ${money(f.stripeMinor)}.`;
    case "tax_reversal_not_booked": return `A refund of ${money(f.commerceMinor)} on ${order} went through, but no tax reversal was booked at Stripe Tax. Stripe Tax still holds the tax.`;
    default: return `Stripe and ${order} disagree${ref}.`;
  }
}
