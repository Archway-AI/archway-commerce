// What the shop's own Stripe account says about its money, read-only: the balance, the payouts and the balance transactions (docs/finance.md).
//
// A port with two adapters, and one contract (port.test.ts runs it against both):
//   stripeFinance(secretKey)  reads GET /v1/balance, /v1/payouts and /v1/balance_transactions through stripe-node
//   FakeFinance (fake.ts)     answers from lists a test or the admin's Playwright engine fills in
// Stripe's objects are parsed into the types below here, at the boundary: money is bigint minor units, times are Dates, and the ids of the charge,
// payment intent, refund and dispute behind a transaction are read from its expanded `source`.
import type Stripe from "stripe";
import { loadStripe, stripeOptions, type StripePortOptions } from "../checkout/stripe.ts";
import type { CallOptions } from "../checkout/stripe.ts";
import { isLiveStripeKey } from "../shop/payments.ts";
import { PAYOUT_STATUS } from "./mapping.ts";
import type { StripePayoutStatus } from "./mapping.ts";

/** An amount of one currency. `currency` is upper case (Shopify's CurrencyCode). */
export type Amount = { amountMinor: bigint; currency: string };

export type StripeBalance = { available: Amount[]; pending: Amount[] };

export type StripePayout = {
  id: string;
  status: StripePayoutStatus;
  amountMinor: bigint;
  currency: string;
  arrivalDate: Date;
  created: Date;
  /** Stripe's automatic payouts can list their transactions; a manual payout cannot. */
  automatic: boolean;
  livemode: boolean;
};

/** What a transaction's `source` is. `other` covers every object Finance does not link to an order (transfers, top-ups, fees…). */
export type SourceKind = "charge" | "refund" | "dispute" | "payout" | "other";

export type StripeBalanceTxn = {
  id: string;
  /** Stripe's `type` and `reporting_category`; mapping.ts turns the category into Shopify's transaction type. */
  type: string;
  reportingCategory: string;
  amountMinor: bigint;
  feeMinor: bigint;
  netMinor: bigint;
  currency: string;
  status: "available" | "pending";
  created: Date;
  availableOn: Date;
  source: { id: string; kind: SourceKind } | null;
  chargeId: string | null;
  paymentIntentId: string | null;
  refundId: string | null;
  disputeId: string | null;
  livemode: boolean;
};

export interface FinancePort {
  /** Whether the account is live: the dispute links point at Stripe's live or test dashboard. */
  readonly livemode: boolean;
  getBalance(o: CallOptions): Promise<StripeBalance>;
  /** Newest first. */
  listPayouts(p: { createdGte?: Date; limit: number }, o: CallOptions): AsyncIterable<StripePayout>;
  /** Newest first. `payout`: only the transactions paid out in that (automatic) payout. */
  listBalanceTransactions(p: { payout?: string; createdGte?: Date; limit: number }, o: CallOptions): AsyncIterable<StripeBalanceTxn>;
}

/** The Stripe API refused, could not be reached, or answered with something this code cannot read. The message is Stripe's own; it never holds the key. */
export class FinanceError extends Error {}

const date = (unixSeconds: number) => new Date(unixSeconds * 1000);
const idOf = (value: string | { id: string } | null | undefined) => (typeof value === "string" ? value : value?.id) ?? null;

/** A Stripe payout, from the API or a `payout.*` webhook. */
export function payoutFromStripe(p: Pick<Stripe.Payout, "id" | "status" | "amount" | "currency" | "arrival_date" | "created" | "automatic" | "livemode">): StripePayout {
  if (!Object.hasOwn(PAYOUT_STATUS, p.status)) throw new FinanceError(`payout ${p.id} has a status this code does not know: ${p.status}`);
  return {
    id: p.id, status: p.status as StripePayoutStatus, amountMinor: BigInt(p.amount), currency: p.currency.toUpperCase(),
    arrivalDate: date(p.arrival_date), created: date(p.created), automatic: p.automatic, livemode: p.livemode,
  };
}

/** The object kinds a source id starts with, for a source that was not expanded. */
const PREFIX: [RegExp, SourceKind][] = [[/^(ch|py)_/, "charge"], [/^(re|pyr)_/, "refund"], [/^(dp|du)_/, "dispute"], [/^po_/, "payout"]];
const OBJECT: Record<string, SourceKind> = { charge: "charge", refund: "refund", dispute: "dispute", payout: "payout" };

type Source = { id: string; object?: string; charge?: string | { id: string } | null; payment_intent?: string | { id: string } | null };

export function balanceTxnFromStripe(t: Pick<Stripe.BalanceTransaction, "id" | "type" | "reporting_category" | "amount" | "fee" | "net" | "currency" | "status" | "created" | "available_on"> & {
  source: string | Source | null; livemode?: boolean;
}, accountLive = false): StripeBalanceTxn {
  const source = typeof t.source === "string" ? { id: t.source } as Source : t.source;
  const kind: SourceKind | null = !source ? null
    : (source.object && OBJECT[source.object]) || PREFIX.find(([re]) => re.test(source.id))?.[1] || "other";
  return {
    id: t.id, type: t.type, reportingCategory: t.reporting_category, amountMinor: BigInt(t.amount), feeMinor: BigInt(t.fee), netMinor: BigInt(t.net),
    currency: t.currency.toUpperCase(), status: t.status === "available" ? "available" : "pending", created: date(t.created), availableOn: date(t.available_on),
    source: source && kind ? { id: source.id, kind } : null,
    chargeId: kind === "charge" ? source!.id : kind === "refund" || kind === "dispute" ? idOf(source!.charge) : null,
    paymentIntentId: kind === "charge" || kind === "refund" || kind === "dispute" ? idOf(source!.payment_intent) : null,
    refundId: kind === "refund" ? source!.id : null,
    disputeId: kind === "dispute" ? source!.id : null,
    livemode: t.livemode ?? accountLive,
  };
}

const amounts = (list: { amount: number; currency: string }[]): Amount[] => list.map((a) => ({ amountMinor: BigInt(a.amount), currency: a.currency.toUpperCase() }));

/** stripe-node's errors, and anything this file cannot parse, leave as FinanceError. */
async function* guarded<T, R>(getStripe: () => Promise<Stripe>, list: (stripe: Stripe) => AsyncIterable<T>, parse: (item: T) => R): AsyncIterable<R> {
  try {
    for await (const item of list(await getStripe())) yield parse(item);
  } catch (error) {
    throw error instanceof FinanceError ? error : new FinanceError(error instanceof Error ? error.message : "Stripe could not be reached");
  }
}

/** `overrides` is for tests that point the client at a server of their own. */
export function stripeFinance(secretKey: string, overrides: StripePortOptions = {}): FinancePort {
  const { config, request } = stripeOptions(overrides);
  let client: Promise<Stripe> | undefined;
  const getStripe = () => client ??= loadStripe().then((StripeCtor) => new StripeCtor(secretKey, config));
  const created = (gte?: Date) => (gte ? { created: { gte: Math.floor(gte.getTime() / 1000) } } : {});
  const livemode = isLiveStripeKey(secretKey);
  return {
    livemode,
    async getBalance(o) {
      try {
        const b = await (await getStripe()).balance.retrieve(undefined, request(o));
        return { available: amounts(b.available), pending: amounts(b.pending) };
      } catch (error) {
        throw new FinanceError(error instanceof Error ? error.message : "Stripe could not be reached");
      }
    },
    listPayouts: (p, o) => guarded(getStripe, (stripe) => stripe.payouts.list({ limit: p.limit, ...created(p.createdGte) }, request(o)), payoutFromStripe),
    listBalanceTransactions: (p, o) => guarded(getStripe, (stripe) => stripe.balanceTransactions.list(
      { limit: p.limit, expand: ["data.source"], ...(p.payout ? { payout: p.payout } : {}), ...created(p.createdGte) }, request(o),
    ), (t) => balanceTxnFromStripe(t as Parameters<typeof balanceTxnFromStripe>[0], livemode)),
  };
}
