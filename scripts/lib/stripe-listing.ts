// Turns saved Stripe list JSON (charges, and as needed refunds, payment intents and invoices) into the provider set of a reconciler
// snapshot: Stripe's own listing of the named shops for a stated period. Offline: it reads the JSON it is given, imports no Stripe client,
// makes no network call and reads no key.
//
// - One payment per payment intent: its charges (a declined attempt and the paid retry, or several captures) sum their succeeded
//   amount_captured. A charge with no payment intent is its own payment.
// - A charge's shop is its metadata.org_id, else its payment intent's, else the org_id its invoice's subscription carries (a subscription
//   invoice's charge and payment intent carry none of their own).
// - Refunds come from the refunds list and from each charge's embedded refunds. A refund takes its charge's shop and payment intent. A
//   refund whose charge is not in the list (one made before the period) takes its payment intent's shop, found as for a charge, else its
//   own metadata.org_id.
// - A charge or refund that appears twice (a page saved twice) counts once.
// - A record of a shop the listing does not cover is left out. A record whose shop cannot be told is left out and its id returned in
//   `unattributed`. Those that moved money also go into the provider set, so the reconciler never reports agreement while that money is
//   unplaced: a charge with an amount_captured that did not fail, and a refund that did not fail or get canceled.
// - A payment with a succeeded charge outside the period is dated by it, so the whole payment reads as outside the period.
// - Records keep their `created` time and are not filtered by the period: the reconciler marks a key with a record outside the period as
//   not comparable, so a period that cuts a payment from its refund reads as such, never as money missing.
import { canonicalOrg, minor } from "./reconciler-snapshot.ts";
import type { Period, ProviderPayment, ProviderRefund, ProviderSet, Unattributed } from "./reconciler-snapshot.ts";

type Ref = string | { id: string } | null | undefined;
type Metadata = Record<string, string> | null | undefined;

export type StripeRefund = { id: string; amount: number; status?: string | null; currency?: string | null; created: number; charge?: Ref; payment_intent?: Ref; metadata?: Metadata };
export type StripeCharge = {
  id: string; status: string; payment_intent?: Ref; amount_captured: number; currency: string; created: number; metadata?: Metadata; invoice?: Ref;
  refunds?: { data?: StripeRefund[] } | null;
};
export type StripePaymentIntent = { id: string; metadata?: Metadata; invoice?: Ref };
type InvoicePayment = { payment?: { payment_intent?: Ref; charge?: Ref } | null };
export type StripeInvoice = {
  id: string; payment_intent?: Ref; charge?: Ref; payments?: { data?: InvoicePayment[] } | null; metadata?: Metadata;
  parent?: { subscription_details?: { metadata?: Metadata } | null } | null; subscription_details?: { metadata?: Metadata } | null;
};
export type StripeLists = { charges: readonly StripeCharge[]; refunds?: readonly StripeRefund[]; paymentIntents?: readonly StripePaymentIntent[]; invoices?: readonly StripeInvoice[] };

const idOf = (ref: Ref): string | null => (typeof ref === "string" ? ref : ref?.id ?? null);

/**
 * The records of one saved Stripe list: a list object (`{"object": "list", "data": [...], "has_more": false}`) or an array of such pages.
 * A listing that says it has more is refused: a truncated listing that claims coverage would read as money missing at Stripe.
 */
export function readStripeList<T>(text: string, what: string): T[] {
  const parsed: unknown = JSON.parse(text);
  const pages = Array.isArray(parsed) ? parsed : [parsed];
  return pages.flatMap((page, i) => {
    if (!page || typeof page !== "object" || (page as { object?: unknown }).object !== "list" || !Array.isArray((page as { data?: unknown }).data)) {
      throw new Error(`${what}: page ${i + 1} is not a Stripe list object`);
    }
    if (i === pages.length - 1 && (page as { has_more?: unknown }).has_more !== false) throw new Error(`${what}: the last page has more; save every page`);
    return (page as { data: T[] }).data;
  });
}

/** Unix seconds from `1767225600` or an ISO 8601 time. */
export function parseTime(text: string): number {
  const seconds = /^\d+$/.test(text) ? Number(text) : Date.parse(text) / 1000;
  if (!Number.isSafeInteger(seconds)) throw new Error(`${text} is not Unix seconds or an ISO 8601 time`);
  return seconds;
}

const SETTLED = ["succeeded", "pending", "failed", "canceled"];

/** Stripe's listing of `orgs` for `period`, as the provider set of a snapshot. */
export function providerExportFromStripe(coverage: { orgs: readonly string[]; period: Period }, lists: StripeLists): { provider: ProviderSet; unattributed: string[] } {
  const covered = new Set(coverage.orgs.map(canonicalOrg));
  if (!(coverage.period.start < coverage.period.end)) throw new Error("The period must start before it ends");
  const intents = new Map((lists.paymentIntents ?? []).map((pi) => [pi.id, pi]));
  const invoices = lists.invoices ?? [];
  const invoiceOf = (charge: Pick<StripeCharge, "id" | "invoice">, intent: string | null): StripeInvoice | undefined => {
    const named = idOf(charge.invoice) ?? (intent ? idOf(intents.get(intent)?.invoice) : null);
    return invoices.find((inv) => inv.id === named
      || (intent !== null && idOf(inv.payment_intent) === intent) || idOf(inv.charge) === charge.id
      || (inv.payments?.data ?? []).some((p) => (intent !== null && idOf(p.payment?.payment_intent) === intent) || idOf(p.payment?.charge) === charge.id));
  };
  const orgOf = (charge: Pick<StripeCharge, "id" | "invoice" | "metadata">, intent: string | null): string | null => {
    const inv = invoiceOf(charge, intent);
    const named = charge.metadata?.org_id ?? (intent ? intents.get(intent)?.metadata?.org_id : undefined)
      ?? inv?.parent?.subscription_details?.metadata?.org_id ?? inv?.subscription_details?.metadata?.org_id ?? inv?.metadata?.org_id;
    return named ? canonicalOrg(named) : null;
  };

  // Every record whose shop cannot be told; the value is what the snapshot carries, null when the record moved no money.
  const unattributed = new Map<string, Unattributed | null>();
  const byCharge = new Map<string, { merchant: string; paymentId: string; currency: string }>();
  const byIntent = new Map<string, { merchant: string; currency: string; charges: StripeCharge[] }>();
  for (const charge of new Map(lists.charges.map((c) => [c.id, c])).values()) {
    const intent = idOf(charge.payment_intent);
    const paymentId = intent ?? charge.id;
    const merchant = orgOf(charge, intent);
    if (!merchant) {
      const moved = charge.status !== "failed" && charge.amount_captured > 0;
      unattributed.set(charge.id, moved ? { set: "payments", id: charge.id, payment_id: paymentId } : null);
      continue;
    }
    const currency = charge.currency.toUpperCase();
    byCharge.set(charge.id, { merchant, paymentId, currency });
    const payment = byIntent.get(paymentId) ?? { merchant, currency, charges: [] };
    if (payment.merchant !== merchant || payment.currency !== currency) throw new Error(`The charges of ${paymentId} name different shops or currencies`);
    payment.charges.push(charge);
    byIntent.set(paymentId, payment);
  }

  const payments: ProviderPayment[] = [];
  for (const [id, { merchant, currency, charges }] of byIntent) {
    if (!covered.has(merchant)) continue;
    const succeeded = charges.filter((c) => c.status === "succeeded");
    const captured = succeeded.reduce((sum, c) => sum + BigInt(minor(c.amount_captured, `charge ${c.id} amount_captured`)), 0n);
    const status = SETTLED.find((s) => charges.some((c) => c.status === s)) ?? "failed";
    // A capture outside the period puts the payment outside it: the sum holds money the period does not.
    const outside = succeeded.find((c) => c.created < coverage.period.start || c.created >= coverage.period.end);
    payments.push({ id, merchant, currency, captured_minor: captured.toString(), status, source: "provider_export", created: outside?.created ?? Math.min(...charges.map((c) => c.created)) });
  }

  const refunds = new Map<string, ProviderRefund>();
  const allRefunds = [...(lists.refunds ?? []), ...lists.charges.flatMap((c) => (c.refunds?.data ?? []).map((r) => ({ ...r, charge: r.charge ?? c.id })))];
  for (const r of allRefunds) {
    if (refunds.has(r.id)) continue;
    const chargeId = idOf(r.charge);
    const intent = idOf(r.payment_intent);
    let owner = (chargeId ? byCharge.get(chargeId) : undefined) ?? [...byCharge.values()].find((c) => intent !== null && c.paymentId === intent);
    if (!owner) {
      const named = orgOf({ id: chargeId ?? "" }, intent) ?? r.metadata?.org_id;
      const paymentId = intent ?? chargeId;
      if (named && paymentId && r.currency) owner = { merchant: canonicalOrg(named), paymentId, currency: r.currency.toUpperCase() };
    }
    if (!owner) {
      // Of two copies of one refund, one that moved money is enough.
      unattributed.set(r.id, unattributed.get(r.id) ?? (r.status === "failed" || r.status === "canceled" ? null : { set: "refunds", id: r.id }));
      continue;
    }
    if (!covered.has(owner.merchant)) continue;
    refunds.set(r.id, {
      id: r.id, merchant: owner.merchant, payment_id: owner.paymentId, currency: (r.currency ?? owner.currency).toUpperCase(),
      amount_minor: minor(r.amount, `refund ${r.id} amount`), status: r.status ?? "succeeded", source: "provider_export", created: r.created,
    });
  }

  return {
    provider: {
      name: "stripe", merchants: [...covered].sort(), period: coverage.period, payments, refunds: [...refunds.values()],
      unattributed: [...unattributed.values()].filter((u) => u !== null),
    },
    unattributed: [...unattributed.keys()],
  };
}
