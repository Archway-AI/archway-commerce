// Stripe's words for money, in Shopify's (docs/finance.md, "Mapping from Stripe"). One table each; nothing else in src/finance branches on these values.

/** Stripe's payout statuses: Shopify's ShopifyPaymentsPayoutStatus, and the order a payout moves through (a late event never moves it back). */
export const PAYOUT_STATUS = {
  pending: { shopify: "SCHEDULED", rank: 0 },
  in_transit: { shopify: "IN_TRANSIT", rank: 1 },
  paid: { shopify: "PAID", rank: 2 },
  // A paid payout can still fail (the bank returns it); failed and canceled are where a payout ends.
  failed: { shopify: "FAILED", rank: 3 },
  canceled: { shopify: "CANCELED", rank: 3 },
} as const;
export type StripePayoutStatus = keyof typeof PAYOUT_STATUS;
export type ShopifyPayoutStatus = (typeof PAYOUT_STATUS)[StripePayoutStatus]["shopify"];

/** The Stripe statuses a Shopify payout status filter asks for. */
export const stripePayoutStatusesOf = (shopify: string): StripePayoutStatus[] =>
  (Object.keys(PAYOUT_STATUS) as StripePayoutStatus[]).filter((s) => PAYOUT_STATUS[s].shopify === shopify);

/** Where a Shopify transaction type counts in a payout's summary; `null`: the payout's own movement, not money in it. */
type Bucket = "charges" | "refunds" | "adjustments" | null;

/** Shopify's ShopifyPaymentsTransactionType values that Stripe's balance transactions map to, with their summary bucket. */
export const TRANSACTION_TYPE = {
  CHARGE: "charges",
  REFUND: "refunds",
  REFUND_FAILURE: "refunds",
  DISPUTE_WITHDRAWAL: "adjustments",
  DISPUTE_REVERSAL: "adjustments",
  ADJUSTMENT: "adjustments",
  STRIPE_FEE: "adjustments",
  TRANSFER: null,
  TRANSFER_FAILURE: null,
  TRANSFER_CANCEL: null,
} as const satisfies Record<string, Bucket>;
export type ShopifyTransactionType = keyof typeof TRANSACTION_TYPE;
export const isTransactionType = (value: unknown): value is ShopifyTransactionType => typeof value === "string" && Object.hasOwn(TRANSACTION_TYPE, value);
export const typesIn = (bucket: Exclude<Bucket, null>): ShopifyTransactionType[] =>
  (Object.keys(TRANSACTION_TYPE) as ShopifyTransactionType[]).filter((t) => TRANSACTION_TYPE[t] === bucket);
/** Every type that is money in the shop's balance, not a payout of it. */
export const MONEY_TYPES = (Object.keys(TRANSACTION_TYPE) as ShopifyTransactionType[]).filter((t) => TRANSACTION_TYPE[t] !== null);
export const DISPUTE_TYPES: ShopifyTransactionType[] = ["DISPUTE_WITHDRAWAL", "DISPUTE_REVERSAL"];

/** By Stripe's `reporting_category`. A dispute's category says only "dispute": its sign says whether the money left or came back. */
const BY_CATEGORY: Record<string, ShopifyTransactionType | ((amountMinor: bigint) => ShopifyTransactionType)> = {
  charge: "CHARGE",
  refund: "REFUND",
  refund_failure: "REFUND_FAILURE",
  dispute: (amount) => (amount < 0n ? "DISPUTE_WITHDRAWAL" : "DISPUTE_REVERSAL"),
  dispute_reversal: "DISPUTE_REVERSAL",
  fee: "STRIPE_FEE",
  payout: "TRANSFER",
  payout_reversal: "TRANSFER_FAILURE",
};

export function transactionType(reportingCategory: string, amountMinor: bigint): ShopifyTransactionType {
  const mapped = Object.hasOwn(BY_CATEGORY, reportingCategory) ? BY_CATEGORY[reportingCategory] : "ADJUSTMENT";
  return typeof mapped === "function" ? mapped(amountMinor) : mapped;
}

/** Shopify's ShopifyPaymentsSourceType, by what a transaction's Stripe source is. */
export const SOURCE_TYPE = { charge: "CHARGE", refund: "REFUND", dispute: "DISPUTE", payout: "TRANSFER", other: "ADJUSTMENT" } as const;

const DISPUTE_STATUS: Record<string, ShopifyDisputeStatus> = {
  warning_needs_response: "NEEDS_RESPONSE",
  needs_response: "NEEDS_RESPONSE",
  open: "NEEDS_RESPONSE",
  closed: "ACCEPTED",
  warning_under_review: "UNDER_REVIEW",
  under_review: "UNDER_REVIEW",
  charge_refunded: "CHARGE_REFUNDED",
  won: "WON",
  warning_closed: "WON",
  lost: "LOST",
};
export const DISPUTE_STATUSES = ["NEEDS_RESPONSE", "UNDER_REVIEW", "CHARGE_REFUNDED", "ACCEPTED", "WON", "LOST"] as const;
export type ShopifyDisputeStatus = (typeof DISPUTE_STATUSES)[number];
export const isDisputeStatus = (value: unknown): value is ShopifyDisputeStatus => typeof value === "string" && (DISPUTE_STATUSES as readonly string[]).includes(value);
export function disputeStatus(status: string, outcome?: string | null): ShopifyDisputeStatus {
  const effective = status === "closed" && (outcome === "won" || outcome === "lost") ? outcome : status;
  return Object.hasOwn(DISPUTE_STATUS, effective) ? DISPUTE_STATUS[effective] : "UNDER_REVIEW";
}
export const stripeDisputeStatusesOf = (shopify: ShopifyDisputeStatus): string[] => Object.keys(DISPUTE_STATUS).filter((s) => DISPUTE_STATUS[s] === shopify);

/** cm__disputes.kind as Shopify's DisputeType. */
export const DISPUTE_TYPE = { chargeback: "CHARGEBACK", inquiry: "INQUIRY" } as const;
