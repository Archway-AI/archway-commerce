// The slice of the Stripe API that checkout uses, behind an interface so tests can supply a fake and so
// no code outside this file depends on stripe-node's client shape.
import { createHmac, timingSafeEqual } from "node:crypto";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { isIP, type Socket } from "node:net";
import type Stripe from "stripe";
import { fromStripeAmount, minorAsNumber, negateMinor, numberAsMinor, subtractMinor, sumMinor } from "../money/money.ts";

let stripeModule: Promise<typeof import("stripe")["default"]> | undefined;
/** Lazily loads `stripe` on first API call so engine cold start pays zero SDK import cost. */
export function loadStripe(): Promise<typeof import("stripe")["default"]> {
  return stripeModule ??= import("stripe").then((m) => m.default);
}

export type CheckoutSession = Stripe.Checkout.Session;
export type StripeEvent = Stripe.Event;
export type RetrievedSession = Pick<CheckoutSession, "id" | "status" | "payment_status"> & Partial<CheckoutSession>;
export type TaxTransactionView = {
  id: string;
  type: string;
  originalTransaction: string | null;
  lineItems: { amount: number; amountTax: number; reference: string }[];
  shippingAmountTax: number | null;
};

/** Stripe preview API version required when redeeming Shared Payment Tokens (`spt_*`) on PaymentIntents. */
export const STRIPE_SPT_API_VERSION = "2026-09-30.preview";

export type ConfirmPaymentIntentParams = {
  amount: number;
  currency: string;
  /** Standard Stripe PaymentMethod id (e.g. `pm_card_visa` in test mode). */
  paymentMethod?: string;
  /** Legacy Stripe card token (e.g. `tok_visa` in test mode). */
  cardToken?: string;
  /** Stripe Shared Payment Token (`spt_*`), redeemed with `STRIPE_SPT_API_VERSION`. */
  sharedPaymentGrantedToken?: string;
  receiptEmail?: string;
  metadata: Record<string, string>;
  shipping?: Stripe.PaymentIntentCreateParams.Shipping;
};

export type PaymentIntentResult = {
  id: string;
  status: string;
  amount: number;
  amountReceived: number;
  currency: string;
  chargeId: string | null;
  clientSecret: string | null;
  declineCode?: string | null;
  errorMessage?: string | null;
  /**
   * Set on a refusal made here without asking the provider (a token this server cannot read, one that expired or was spent). It is not the provider's
   * answer, so on a retry it says nothing about an earlier try that may have taken the money (src/checkout/core.ts, payAttempt).
   */
  local?: true;
};

export type StripePaymentMethodCard = {
  id: string;
  type: "card";
  customer: string | null;
  card: { brand: string; last4: string; exp_month: number; exp_year: number };
  billing_details: { name: string | null };
};

/**
 * Every Stripe call names its bound. `timeoutMs` is how long one try may take. `retries` is 0 on a request that must
 * answer (a shopper or a webhook) and 1 on a create, which is idempotent, or on a batch read that can spend the client's
 * own budget. Omitting this argument is a type error: a new call site cannot ship on the client's defaults by accident.
 */
export type CallOptions = { timeoutMs: number; retries: 0 | 1 };
/** A card error as Stripe puts it on a payment intent (`last_payment_error`): `card_declined`, `insufficient_funds`, and the message for the customer. */
export type PaymentError = { code: string | null; decline_code: string | null; message: string | null };

export class TaxReconciliationError extends Error {}

export type TaxReversalLine = { reference: string; amountMinor: number; taxMinor: number };

export type TaxReversalResult = {
  id: string;
  /** Provider-returned reversed per-line net and tax amounts (positive minor units), when Stripe returned line_items. */
  lines?: TaxReversalLine[];
  /** Provider-returned reversed shipping tax (positive minor units), when Stripe returned shipping_cost. */
  shippingTaxMinor?: number;
  /** Provider-returned total tax reversed across returned lines and shipping (positive minor units). */
  taxMinor?: number;
  /** True only when the provider response supplied line_items and/or shipping_cost breakdown. */
  providerBreakdownVerified?: boolean;
};

type StripeReversalItemLike = { reference: string; amount: number; amount_tax: number; tax_behavior?: string };

/** Extracts positive minor-unit reversal totals and per-line amounts from a Stripe Tax reversal transaction response. */
export function extractStripeReversalBreakdown(
  reversed: {
    id: string;
    line_items?: { data?: StripeReversalItemLike[] } | null;
    shipping_cost?: { amount?: number; amount_tax: number; tax_behavior?: string } | null;
  },
  pagedLines?: readonly StripeReversalItemLike[],
): TaxReversalResult {
  const rawItems = pagedLines ?? (Array.isArray(reversed.line_items?.data) ? reversed.line_items.data : undefined);
  const hasShipping = Boolean(reversed.shipping_cost && typeof reversed.shipping_cost === "object");
  if (!rawItems && !hasShipping) {
    return { id: reversed.id, providerBreakdownVerified: false };
  }
  const byRef = new Map<string, { net: bigint; tax: bigint }>();
  const lineTaxParts: bigint[] = [];
  if (rawItems) {
    for (const item of rawItems) {
      if (!Number.isSafeInteger(item.amount) || !Number.isSafeInteger(item.amount_tax)) {
        throw new TaxReconciliationError(`Stripe Tax reversal ${reversed.id} returned non-integer amounts for ${item.reference}`);
      }
      const tax = negateMinor(numberAsMinor(item.amount_tax));
      const amount = negateMinor(numberAsMinor(item.amount));
      const net = item.tax_behavior === "inclusive" ? subtractMinor(amount, tax) : amount;
      lineTaxParts.push(tax);
      const prev = byRef.get(item.reference);
      byRef.set(item.reference, prev
        ? { net: sumMinor([prev.net, net]), tax: sumMinor([prev.tax, tax]) }
        : { net, tax });
    }
  }
  let shippingTaxBig: bigint | undefined;
  if (hasShipping) {
    const rawShippingTax = reversed.shipping_cost!.amount_tax;
    if (!Number.isSafeInteger(rawShippingTax)) {
      throw new TaxReconciliationError(`Stripe Tax reversal ${reversed.id} returned non-integer shipping tax`);
    }
    shippingTaxBig = negateMinor(numberAsMinor(rawShippingTax));
  }
  const totalTax = sumMinor([...lineTaxParts, ...(shippingTaxBig !== undefined ? [shippingTaxBig] : [])]);
  const lines = rawItems
    ? [...byRef.entries()].map(([reference, { net, tax }]) => ({ reference, amountMinor: minorAsNumber(net), taxMinor: minorAsNumber(tax) }))
    : undefined;
  return {
    id: reversed.id,
    ...(lines !== undefined ? { lines } : {}),
    ...(shippingTaxBig !== undefined ? { shippingTaxMinor: minorAsNumber(shippingTaxBig) } : {}),
    taxMinor: minorAsNumber(totalTax),
    providerBreakdownVerified: true,
  };
}

export type HistoricalTaxSource = { kind: "calculation" | "transaction" | "checkout"; id: string };
export type HistoricalTaxLine = { reference: string; quantity: number; amount: number; tax: number; behavior: string };

/**
 * One Stripe Tax transaction as the reconcile reads it. `grossMinor` is the whole of its lines and shipping with tax included, `taxMinor` the tax in it; both are
 * negative on a reversal. `originalTransaction` is the sale a reversal takes back.
 */
export type TaxTransactionRecord = { id: string; type: "transaction" | "reversal"; originalTransaction: string | null; currency: string; grossMinor: bigint; taxMinor: bigint };

/** An address on a Stripe customer or card, by the parts Stripe Tax places it with, and which of Stripe's addresses it is. */
export type StripeTaxAddress = { source: "shipping" | "address" | "payment_method"; address: { country: string | null; state: string | null; postalCode: string | null } };
/** An address with at least one part Stripe Tax reads, or null for an empty one (Stripe then looks at the next). */
const placed = (a: Stripe.Address | null | undefined): StripeTaxAddress["address"] | null =>
  a && (a.country || a.state || a.postal_code) ? { country: a.country ?? null, state: a.state ?? null, postalCode: a.postal_code ?? null } : null;

export type StripePortOptions = Partial<Pick<Stripe.StripeConfig, "host" | "port" | "protocol" | "timeout" | "maxNetworkRetries">> & { stripeAccount?: string };

export function stripeOptions({ stripeAccount, ...overrides }: StripePortOptions) {
  if (stripeAccount !== undefined && (typeof stripeAccount !== "string" || !/^acct_[A-Za-z0-9]+$/.test(stripeAccount))) {
    throw new TypeError("Invalid stripeAccount");
  }
  const config = {
    ...overrides,
    timeout: overrides.timeout ?? STRIPE_TIMEOUT_MS,
    maxNetworkRetries: overrides.maxNetworkRetries ?? STRIPE_MAX_NETWORK_RETRIES,
  };
  const scope = stripeAccount ? { stripeAccount } : {};
  return { config, scope, request: (o: CallOptions) => ({ ...scope, ...bounded(o, config) }) };
}

type CapturedIntent = Pick<PaymentIntentResult, "id" | "status" | "amount" | "amountReceived" | "currency" | "chargeId"> & Pick<Stripe.PaymentIntent, "livemode" | "metadata">;
type CanceledIntent = Pick<CapturedIntent, "id" | "status"> & Partial<CapturedIntent>;

type EvidenceReceipt = Pick<Stripe.Dispute, "id" | "livemode" | "status" | "evidence_details">;
export interface StripePort {
  uploadEvidence?(file: import("../payments/evidence.ts").Attachment, key: string, options: CallOptions): Promise<{ id: string }>;
  updateDispute?(id: string, evidence: Stripe.DisputeUpdateParams.Evidence, key: string, options: CallOptions): Promise<EvidenceReceipt>;
  retrieveDispute?(id: string, options: CallOptions): Promise<EvidenceReceipt>;
  forRoute?(route: import("../payments/port.ts").Route): StripePort;
  ensurePaymentMethodDomain?(domainName: string, idempotencyKey: string, options: CallOptions, beforeEnable?: () => Promise<void>): Promise<Stripe.PaymentMethodDomain>;
  disablePaymentMethodDomain?(domainId: string, idempotencyKey: string, options: CallOptions): Promise<Stripe.PaymentMethodDomain>;
  validatePaymentMethodDomain?(domainId: string, options: CallOptions): Promise<Stripe.PaymentMethodDomain>;
  capturePaymentIntent?(id: string, params: { amount_to_capture?: number } | undefined, idempotencyKey: string, options: CallOptions): Promise<CapturedIntent>;
  retrievePaymentMethod?(id: string, options: CallOptions): Promise<StripePaymentMethodCard | null>;
  historicalTaxLines(source: HistoricalTaxSource, options: CallOptions): Promise<HistoricalTaxLine[]>;
  /** With `expand: ["line_items"]`, `lineTaxes` holds every line's tax by reference, read across all of the calculation's pages. */
  calculateTax(params: Stripe.Tax.CalculationCreateParams, key: string, options: CallOptions): Promise<{
    id: string | null;
    amount_total: number;
    /** The tax inside the lines and shipping sent with tax_behavior "inclusive". */
    tax_amount_inclusive?: number;
    lineTaxes?: Record<string, number>;
    shipping_cost?: { amount_tax: number } | null;
    line_items?: { has_more: boolean; data: { reference: string; amount_tax: number }[] } | null;
  }>;
  recordTax(calculation: string, reference: string, options: CallOptions): Promise<{ id: string }>;
  /** Takes `amountMinor` (tax included) of a recorded tax transaction back. `reference` must be unique across the account's tax transactions. */
  reverseTax(transaction: string, amountMinor: number, reference: string, idempotencyKey: string, options: CallOptions, lines?: TaxReversalLine[]): Promise<TaxReversalResult>;
  /** Puts `amountMinor` (tax included) of a recorded tax transaction back after a reversal of it was returned (the bank sent the refund back): a new sale for that amount, on the original's customer details. `reference` is unique across the account's tax transactions. */
  restoreTax(transaction: string, amountMinor: number, reference: string, idempotencyKey: string, options: CallOptions, reversalId: string): Promise<{ id: string }>;
  /**
   * GET /v1/tax/transactions/:id with its line items: what Stripe Tax holds for one sale, reversal or correction, or null when it holds no such transaction.
   * Stripe lists no tax transactions, so the reconcile asks for the ids the order tables hold (src/reconcile/tax.ts).
   */
  retrieveTaxTransaction(id: string, options: CallOptions): Promise<TaxTransactionRecord | null>;
  /** Reads a recorded Stripe Tax transaction or reversal back as its per-line figures (the live check in scripts/verify-tax-refund-stripe.ts). The reconcile's `retrieveTaxTransaction` reads the same transaction as totals. */
  retrieveTaxTransactionLines(id: string, options: CallOptions): Promise<TaxTransactionView>;
  createCoupon(params: Stripe.CouponCreateParams, idempotencyKey: string, options: CallOptions): Promise<{ id: string }>;
  /** POST /v1/products: a subscription item's price names a product by id (a session's line makes its own from product_data). */
  createProduct(params: Stripe.ProductCreateParams, idempotencyKey: string, options: CallOptions): Promise<{ id: string }>;
  /** Deletes a coupon. A coupon already applied to a session keeps working on it. Throws when there is no such coupon. */
  deleteCoupon(id: string, options: CallOptions): Promise<void>;
  createSession(params: Stripe.Checkout.SessionCreateParams, idempotencyKey: string, options: CallOptions): Promise<{ id: string; url: string | null; client_secret: string | null }>;
  /** Expires an open session. Throws when the session is already complete or expired. */
  expireSession(id: string, options: CallOptions): Promise<void>;
  retrieveSession(id: string, options: CallOptions, params?: Stripe.Checkout.SessionRetrieveParams): Promise<RetrievedSession>;
  listSessions(params: Stripe.Checkout.SessionListParams, options: CallOptions): AsyncIterable<CheckoutSession>;
  /** GET /v1/invoices/:id. `billing_reason` and `parent` say whether it is a subscription's cycle invoice, and whose (subscriptionBillingAttemptCreate). */
  retrieveInvoice(id: string, options: CallOptions): Promise<Pick<Stripe.Invoice, "id" | "status" | "amount_paid" | "currency" | "billing_reason" | "parent">>;
  /**
   * POST /v1/invoices/:id/pay: charges an open invoice on its customer's default payment method, once per idempotency key. A paid invoice is refused
   * (`invoice_already_paid`). A decline throws a StripeCardError. The outcome reaches Archway as invoice.paid or invoice.payment_failed.
   */
  payInvoice(id: string, idempotencyKey: string, options: CallOptions): Promise<{ id: string; status: string | null }>;
  /** GET /v1/invoices/:id/lines, every page: an invoice event embeds its first lines only (`lines.has_more`). */
  listInvoiceLineItems(id: string, options: CallOptions): AsyncIterable<Stripe.InvoiceLineItem>;
  listCharges(params: Stripe.ChargeListParams, options: CallOptions): AsyncIterable<Stripe.Charge>;
  /** GET /v1/disputes, for the reconcile script. */
  listDisputes(params: Stripe.DisputeListParams, options: CallOptions): AsyncIterable<Stripe.Dispute>;
  /**
   * POST /v1/refunds. `idempotencyKey` is stripe-node's per-request option: a second call with the same key returns the first refund instead of
   * making another (Stripe keeps a key for at least 24 hours). The governance request id is the key.
   */
  createRefund(params: Stripe.RefundCreateParams, idempotencyKey: string, options: CallOptions): Promise<{ id: string; status: string | null; amount: number }>;
  /** GET /v1/refunds?charge=... . The charge in a `charge.refunded` event leaves its refund list out, so the webhook asks for it here. */
  listRefunds(params: Stripe.RefundListParams, options: CallOptions): AsyncIterable<Stripe.Refund>;
  /** GET /v1/invoice_payments?invoice=... . An invoice's events on API versions from 2025-03-31.basil name no payment intent: its payments do. */
  listInvoicePayments(params: Stripe.InvoicePaymentListParams, options: CallOptions): AsyncIterable<Stripe.InvoicePayment>;
  /** GET /v1/checkout/sessions/:id/line_items, every page. A session's events leave its line items out, so the webhook asks for them here. */
  listSessionLineItems(id: string, options: CallOptions): AsyncIterable<{ id: string; metadata?: Record<string, string> | null; amount_tax: number; amount_discount?: number }>;
  /** GET /v1/subscriptions/:id: the subscription as Stripe holds it now (its status, its period, its trial), which a recovery takes as the contract's. */
  retrieveSubscription(id: string, options: CallOptions): Promise<Stripe.Subscription>;
  /**
   * GET /v1/subscription_items?subscription=..., every page, each item's price with its product expanded (its metadata names the line's variant).
   * A retrieved subscription embeds its first 10 items only (`items.has_more`).
   */
  listSubscriptionItems(subscriptionId: string, options: CallOptions): AsyncIterable<Stripe.SubscriptionItem>;
  /** DELETE /v1/subscriptions/:id: ends a subscription now, with no further invoice. Cancelling one that is already cancelled is an error at Stripe. */
  cancelSubscription(id: string, idempotencyKey: string, options: CallOptions): Promise<{ id: string; status: string }>;
  /**
   * GET /v1/customers/:id, and GET /v1/payment_methods/:id when the customer has neither a shipping address nor an address: where Stripe Tax places a
   * subscription of this customer on this card, in Stripe's order (docs.stripe.com/tax/customer-locations): the customer's shipping address, else
   * their address, else the card's billing address. Null when none is there (or the customer was deleted). Only reads: the customer is shared by
   * every contract and checkout of the person, so Archway never writes an address to it.
   */
  customerTaxAddress(customerId: string, paymentMethodId: string | null, options: CallOptions): Promise<StripeTaxAddress | null>;
  /** POST /v1/subscriptions: a subscription on a customer's saved card, for a contract made through the Admin API (src/subscriptions/drafts.ts). */
  createSubscription(params: Stripe.SubscriptionCreateParams, idempotencyKey: string, options: CallOptions): Promise<{ id: string; status: string }>;
  /** POST /v1/subscriptions/:id: pause or resume collection, change the items, or move the next charge (`trial_end`). */
  updateSubscription(id: string, params: Stripe.SubscriptionUpdateParams, idempotencyKey: string, options: CallOptions): Promise<{ id: string; status: string }>;
  /** POST /v1/payment_intents: charges an exchange balance or a one-click post-purchase offer off-session on a saved payment method. */
  createPaymentIntent(params: Stripe.PaymentIntentCreateParams, idempotencyKey: string, options: CallOptions): Promise<{ id: string; status: string; amount: number; currency: string; client_secret: string | null }>;
  /** GET /v1/payment_intents/:id: reads the customer and payment_method on an order's original payment intent for off-session exchange charging. */
  /** `last_payment_error`: only the code, decline code and message of the intent's last failed payment, never Stripe's whole error object. */
  retrievePaymentIntent(id: string, options: CallOptions): Promise<{ id: string; livemode?: boolean; amount?: number; amount_capturable?: number; amount_received?: number; currency?: string; created?: number; capture_before?: number; status: string; customer: string | null; payment_method: string | null; latest_charge: string | null; metadata: Record<string, string>; last_payment_error: PaymentError | null }>;
  /**
   * POST /v1/payment_intents (confirm=true): charges an agent payment credential (`pm_*`, `tok_*`, or a Stripe Shared Payment Token `spt_*`).
   * Card declines return a structured `failed` result rather than throwing, so callers surface a clean refusal while network/5xx errors still throw.
   */
  confirmPaymentIntent(params: ConfirmPaymentIntentParams, idempotencyKey: string, options: CallOptions): Promise<PaymentIntentResult>;
  /** POST /v1/payment_intents/:id/cancel: ends a payment that has not succeeded (an agent payment that wants a buyer step Archway cannot run). Throws when it cannot be cancelled. */
  cancelPaymentIntent(id: string, idempotencyKey: string, options: CallOptions): Promise<CanceledIntent>;
  /**
   * The payment intent an agent payment attempt made, found by the `attempt_id` it carries in its metadata, or null when the provider has none.
   * This is how a charge whose response was lost is found again. Stripe's search is eventually consistent (about a minute), so a null is final only after that.
   */
  findPaymentIntent(attemptId: string, options: CallOptions): Promise<PaymentIntentResult | null>;
}

/**
 * stripe-node waits 80 s per try and retries twice by default: three tries can outlast the 120 s after which another request treats a
 * checkout with no session as abandoned, and a function's own time limit. One retry (stripe-node sends an idempotency key on every POST,
 * so a retry cannot double-create) and 10 s per try keep a failed call under about 25 s, two calls in a row under about 50 s.
 */
export const STRIPE_TIMEOUT_MS = 10_000;
export const STRIPE_MAX_NETWORK_RETRIES = 1;

/**
 * How long a new connection to Stripe may take to connect and finish its TLS handshake. The request timeout alone does not bound a stalled handshake:
 * Node's socket idle timer, which stripe-node's timeout is, re-arms once when the queued request bytes meet it, so one try lasted twice its timeout
 * (CHAOS1 F1, docs/verification-chaos.md). A connection that misses this bound is destroyed, which stripe-node reports as a connection error and
 * retries as it retries any (`maxNetworkRetries`). A connection that is up is bounded by the request timeout only, so a slow answer is still waited for.
 */
export const STRIPE_CONNECT_TIMEOUT_MS = 3_000;

/** stripe-node's keep-alive agent, with a connect timeout: the timer starts with the socket and stops when it is connected (and, for TLS, secured). */
function connectBoundedAgent(protocol: "http" | "https", connectTimeoutMs: number) {
  const Base = protocol === "http" ? HttpAgent : HttpsAgent;
  const agent = new Base({ keepAlive: true });
  const create = agent.createConnection.bind(agent) as (...args: unknown[]) => Socket;
  agent.createConnection = ((...args: unknown[]) => {
    const socket = create(...args);
    const timer = setTimeout(() => socket.destroy(new Error(`Stripe connection was not ready within ${connectTimeoutMs} ms`)), connectTimeoutMs);
    timer.unref();
    socket.once(protocol === "http" ? "connect" : "secureConnect", () => clearTimeout(timer));
    socket.once("close", () => clearTimeout(timer));
    return socket;
  }) as typeof agent.createConnection;
  return agent;
}

/** 10s per try and one retry: the Stripe client's own budget, written at a call that has no tighter one. */
export const STRIPE_CLIENT_CALL: CallOptions = { timeoutMs: STRIPE_TIMEOUT_MS, retries: 1 };

/**
 * Stripe's own refusal of a request (a 4xx that is not a conflict or a rate limit): nothing was created, and asking again cannot help. Anything else
 * (a timeout, a connection that dropped, a 5xx, a 409 or 429) leaves it not known whether Stripe made the object: the caller keeps its request open.
 */
export const refusedByStripe = (error: unknown): boolean => {
  const e = error as { type?: string; statusCode?: number } | null;
  return Boolean(e) && (e!.type === "StripeInvalidRequestError" || e!.type === "StripeCardError") && typeof e!.statusCode === "number" && e!.statusCode >= 400 && e!.statusCode < 500 && e!.statusCode !== 409 && e!.statusCode !== 429;
};

/**
 * Stripe holds an idempotency key for at least 24 hours and refuses it with other parameters (`StripeIdempotencyError`, type `idempotency_error`). A session's
 * parameters repeat on every try except when the request began so long ago that the expiry has to move (see `sessionExpiry`): then the key meets new parameters.
 */
export const idempotencyMismatch = (error: unknown): boolean => (error as { type?: string } | null)?.type === "StripeIdempotencyError";

/** What a request is told when its retry came too late for Stripe's key and no earlier session could be found: nothing was made now, and a new request starts clean. */
export const LATE_RETRY_MESSAGE = "Stripe still holds this request's first attempt under the same key, and the link can no longer be made with the same details, because the request first ran more than 23 hours ago. No link was made now and no earlier link could be found. Make a new request.";

/**
 * When a session made for a governance request expires, as seconds since the epoch. It is counted from when the request first ran (`startedAt`), not from this
 * try, so every try of the request sends Stripe the same parameters and Stripe's idempotency key returns the first session instead of refusing the retry.
 * Stripe needs at least 30 minutes of life, so a retry long after the first run (about 23.5 hours) counts from now: its parameters then differ from the first
 * try's, and a key Stripe still holds refuses them (`idempotencyMismatch`).
 */
export function sessionExpiry(startedAt: Date | undefined, now: Date, lifetimeS: number): number {
  const from = startedAt ?? now;
  return Math.max(Math.floor(from.getTime() / 1000) + lifetimeS, Math.floor(now.getTime() / 1000) + 31 * 60);
}

/** The metadata key that names the governance request a session was made for, so a retry can find what an earlier try made. */
export const REQUEST_METADATA = "governance_request_id";

/** The most open sessions one lookup reads. Stripe's list is paged 100 at a time and rate limited: a window fuller than this is too crowded to search. */
export const LOOKUP_MAX_SESSIONS = 300;

/**
 * The open session an earlier try of this governance request made, if any. Stripe cannot list sessions by metadata (SessionListParams has `created`, `customer`,
 * `customer_details.email`, `payment_intent`, `payment_link`, `status` and `subscription`), so this lists the open sessions made since the request first ran
 * and reads each one's metadata. The window is the tightest Stripe allows: from the first run (a session of this request cannot be older), less a minute for
 * the two clocks, to now, and never more than 24 hours back (a session lives at most a day). It reads at most `LOOKUP_MAX_SESSIONS` and then throws: a crowded
 * window is "cannot tell", which keeps the request open, not a reason to hammer Stripe's list. `customer_details.email` is not used: an open session need not
 * have it yet, and a lookup that misses a session makes a second payable link.
 */
export async function findSessionByRequest(stripe: StripePort, requestId: string, firstRunAt: Date | undefined, now: Date = new Date()): Promise<{ id: string; url: string | null } | undefined> {
  const gte = Math.floor(Math.max(firstRunAt?.getTime() ?? 0, now.getTime() - 24 * 3600_000) / 1000) - 60;
  const lte = Math.floor(now.getTime() / 1000) + 60;
  let read = 0;
  for await (const s of stripe.listSessions({ status: "open", created: { gte, lte }, limit: 100 }, STRIPE_CLIENT_CALL)) {
    if (s.metadata?.[REQUEST_METADATA] === requestId) return { id: s.id, url: s.url ?? null };
    if (++read >= LOOKUP_MAX_SESSIONS) throw new Error(`more than ${LOOKUP_MAX_SESSIONS} open sessions were made since this request first ran: the session of an earlier try cannot be looked for`);
  }
  return undefined;
}

/**
 * stripe-node's per-request options. `retries` is `maxNetworkRetries`: 0 gives up after one try.
 * The client was built with its own timeout and retry count, and a test may set those lower. A call cannot wait longer or retry more than that.
 */
function bounded(o: CallOptions, ceiling: { timeout: number; maxNetworkRetries: number }) {
  return {
    timeout: Math.max(1, Math.min(Math.floor(o.timeoutMs), ceiling.timeout)),
    maxNetworkRetries: Math.min(o.retries, ceiling.maxNetworkRetries),
  };
}

/**
 * The subscription rehearsal needs test clocks and full Stripe responses, including livemode. None of these
 * operations are added to the shop's normal StripePort. No live keys, restricted keys or endpoint overrides.
 */
export function stripeTrialTestPort(secretKey: string | undefined) {
  if (!secretKey || !/^sk_test_[a-zA-Z0-9]{16,}$/.test(secretKey)) return undefined;
  let client: Promise<Stripe> | undefined;
  const getStripe = () => client ??= loadStripe().then((StripeCtor) => new StripeCtor(secretKey, {
    maxNetworkRetries: STRIPE_MAX_NETWORK_RETRIES, timeout: STRIPE_TIMEOUT_MS, telemetry: false,
    httpAgent: connectBoundedAgent("https", STRIPE_CONNECT_TIMEOUT_MS),
  }));
  return {
    createCoupon: async (params: Stripe.CouponCreateParams, idempotencyKey: string) => (await getStripe()).coupons.create(params, { idempotencyKey }),
    createSession: async (params: Stripe.Checkout.SessionCreateParams, idempotencyKey: string) => (await getStripe()).checkout.sessions.create(params, { idempotencyKey }),
    sessionWithItems: async (id: string) => (await getStripe()).checkout.sessions.retrieve(id, { expand: ["line_items"] }),
    subscriptionWithInvoice: async (id: string) => (await getStripe()).subscriptions.retrieve(id, { expand: ["latest_invoice"] }),
    endAfterTrial: async (id: string, idempotencyKey: string) => (await getStripe()).subscriptions.update(id, { cancel_at_period_end: true }, { idempotencyKey }),
    createClock: async (name: string, frozenTime: number, idempotencyKey: string) => (await getStripe()).testHelpers.testClocks.create({ name, frozen_time: frozenTime }, { idempotencyKey }),
    createClockCustomer: async (clock: string, run: string, idempotencyKey: string) =>
      (await getStripe()).customers.create({ test_clock: clock, metadata: { archway_validation: run } }, { idempotencyKey }),
    attachTestCard: async (customer: string, idempotencyKey: string) => (await getStripe()).paymentMethods.attach("pm_card_visa", { customer }, { idempotencyKey }),
    createProduct: async (name: string, run: string, idempotencyKey: string) =>
      (await getStripe()).products.create({ name, metadata: { archway_validation: run } }, { idempotencyKey }),
    createSubscription: async (params: Stripe.SubscriptionCreateParams, idempotencyKey: string) => (await getStripe()).subscriptions.create(params, { idempotencyKey }),
    advanceClock: async (id: string, frozenTime: number, idempotencyKey: string) => (await getStripe()).testHelpers.testClocks.advance(id, { frozen_time: frozenTime }, { idempotencyKey }),
    readClock: async (id: string) => (await getStripe()).testHelpers.testClocks.retrieve(id),
  };
}

function intentDetails(pi: Stripe.PaymentIntent): CapturedIntent {
  const chargeId = typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id ?? null;
  return { id: pi.id, status: pi.status, amount: pi.amount, currency: pi.currency, chargeId,
    amountReceived: pi.amount_received, livemode: pi.livemode, metadata: pi.metadata };
}

/** `overrides` is for tests that point the client at a server of their own. */
export function stripePort(secretKey: string, overrides: StripePortOptions & { fetch?: Parameters<typeof Stripe.createFetchHttpClient>[0]; connectTimeout?: number } = {}): StripePort {
  const { fetch: fetchImpl, connectTimeout = STRIPE_CONNECT_TIMEOUT_MS, ...settings } = overrides;
  const { config, request } = stripeOptions(settings);
  let client: Promise<Stripe> | undefined;
  const getStripe = () => client ??= loadStripe().then((StripeCtor) => new StripeCtor(secretKey, {
    ...config,
    ...(fetchImpl ? { httpClient: StripeCtor.createFetchHttpClient(fetchImpl) } : { httpAgent: connectBoundedAgent(settings.protocol ?? "https", connectTimeout) }),
  }));
  async function* lazyList<T>(make: (stripe: Stripe) => AsyncIterable<T>): AsyncIterable<T> {
    for await (const item of make(await getStripe())) yield item;
  }
  return {
    ensurePaymentMethodDomain: async (domainName, idempotencyKey, options, beforeEnable) => {
      const name = domainName.trim().replace(/\.$/, "");
      const labels = name.split(".");
      if (isIP(name) || name.length > 253 || labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
        throw new TypeError("Invalid payment method domain");
      }
      const hostname = name.toLowerCase();
      const deadline = performance.now() + options.timeoutMs;
      const next = () => {
        const timeoutMs = Math.ceil(deadline - performance.now());
        if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Object.assign(new Error("Stripe domain deadline exceeded"), { code: "ETIMEDOUT" });
        return request({ timeoutMs, retries: 0 });
      };
      const domains = (await getStripe()).paymentMethodDomains;
      let cursor: string | undefined;
      for (;;) {
        const page = await domains.list({ domain_name: hostname, starting_after: cursor }, next());
        const domain = page.data.find(item => item.domain_name === hostname);
        if (domain?.enabled) return domain;
        if (domain) {
          await beforeEnable?.();
          return domains.update(domain.id, { enabled: true }, { ...next(), idempotencyKey: `${idempotencyKey}:enable` });
        }
        if (!page.has_more) break;
        const last = page.data.at(-1)?.id;
        if (!last || last === cursor) throw new Error("Invalid Stripe domain pagination");
        cursor = last;
      }
      await beforeEnable?.();
      return domains.create({ domain_name: hostname, enabled: true }, { ...next(), idempotencyKey: `${idempotencyKey}:create` });
    },
    disablePaymentMethodDomain: async (id, idempotencyKey, options) => (await getStripe()).paymentMethodDomains.update(id, { enabled: false }, { ...request(options), idempotencyKey }),
    validatePaymentMethodDomain: async (domainId, options) => (await getStripe()).paymentMethodDomains.validate(domainId, undefined, request(options)),
    historicalTaxLines: async (source, options) => {
      const stripe = await getStripe();
      const lines: HistoricalTaxLine[] = [];
      if (source.kind === "checkout") {
        const items = stripe.checkout.sessions.listLineItems(source.id, { limit: 100, expand: ["data.price.product"] }, request(options));
        for await (const item of items) {
          const product = item.price?.product;
          if (!product || typeof product === "string" || product.deleted || !product.metadata?.variant_id || !item.quantity) continue;
          lines.push({ reference: product.metadata.variant_id, quantity: item.quantity, amount: item.amount_subtotal - item.amount_discount,
            tax: item.amount_tax, behavior: item.price?.tax_behavior ?? "unspecified" });
        }
        return lines;
      }
      const items = source.kind === "transaction" ? stripe.tax.transactions.listLineItems(source.id, { limit: 100 }, request(options))
        : stripe.tax.calculations.listLineItems(source.id, { limit: 100 }, request(options));
      for await (const item of items) lines.push({ reference: item.reference, quantity: item.quantity, amount: item.amount, tax: item.amount_tax, behavior: item.tax_behavior });
      return lines;
    },
    calculateTax: async (params, key, options) => {
      const stripe = await getStripe();
      const quote = await stripe.tax.calculations.create(params, { idempotencyKey: key, ...request(options) });
      if (!params.expand?.includes("line_items")) return quote;
      if (!quote.id || !quote.line_items) throw new Error("Stripe returned no tax calculation lines");
      const items = quote.line_items.has_more
        ? stripe.tax.calculations.listLineItems(quote.id, { limit: 100 }, request(options))
        : quote.line_items.data;
      const lineTaxes: Record<string, number> = {};
      for await (const item of items) lineTaxes[item.reference] = item.amount_tax;
      return { id: quote.id, amount_total: quote.amount_total, tax_amount_inclusive: quote.tax_amount_inclusive, shipping_cost: quote.shipping_cost, lineTaxes };
    },
    recordTax: async (calculation, reference, options) => (await getStripe()).tax.transactions.createFromCalculation({ calculation, reference }, { idempotencyKey: `tax-sale-${reference}`, ...request(options) }),
    reverseTax: async (transaction, amountMinor, reference, idempotencyKey, options, lines) => {
      const stripe = await getStripe();
      const params: Stripe.Tax.TransactionCreateReversalParams = {
        mode: "partial",
        original_transaction: transaction,
        reference,
        expand: ["line_items"],
      };
      if (lines?.length) {
        const originals = new Map<string, Stripe.Tax.TransactionLineItem>();
        for await (const item of stripe.tax.transactions.listLineItems(transaction, { limit: 100 }, request(options))) originals.set(item.reference, item);
        if (sumMinor(lines.flatMap(line => [numberAsMinor(line.amountMinor), numberAsMinor(line.taxMinor)])) !== numberAsMinor(amountMinor)) throw new Error("Refund lines do not add up to the amount reversed");
        params.line_items = lines.map(line => {
          const item = originals.get(line.reference);
          if (!item) throw new TaxReconciliationError(`Tax transaction ${transaction} has no line for ${line.reference}`);
          return { original_line_item: item.id, reference: line.reference, amount_tax: line.taxMinor ? -line.taxMinor : 0,
            amount: minorAsNumber(negateMinor(sumMinor([numberAsMinor(line.amountMinor), item.tax_behavior === "inclusive" ? numberAsMinor(line.taxMinor) : 0n]))) };
        });
      } else {
        params.flat_amount = -amountMinor;
      }
      const reversed = await stripe.tax.transactions.createReversal(params, { idempotencyKey, ...request(options) });
      let pagedLines: Stripe.Tax.TransactionLineItem[] | undefined;
      if (reversed.line_items?.has_more && reversed.id) {
        pagedLines = [];
        for await (const item of stripe.tax.transactions.listLineItems(reversed.id, { limit: 100 }, request(options))) {
          pagedLines.push(item);
        }
      }
      return extractStripeReversalBreakdown(reversed, pagedLines);
    },
    restoreTax: async (transaction, amountMinor, reference, idempotencyKey, options, reversalId) => {
      const stripe = await getStripe();
      const reversal = await stripe.tax.transactions.retrieve(reversalId, undefined, request(options));
      if (reversal.reversal?.original_transaction !== transaction) throw new Error("Refund reversal belongs to a different tax sale");
      const lines = [];
      let tax = -(reversal.shipping_cost?.amount_tax ?? 0);
      for await (const item of stripe.tax.transactions.listLineItems(reversalId, { limit: 100 }, request(options))) {
        tax -= item.amount_tax;
        lines.push({ amount: -item.amount, reference: item.reference, quantity: item.quantity, tax_code: item.tax_code, tax_behavior: item.tax_behavior });
      }
      const shipping = reversal.shipping_cost;
      const customer = reversal.customer_details;
      const params = {
        currency: reversal.currency, line_items: lines,
        customer_details: { ...(customer.address ? { address: customer.address } : {}), ...(customer.address_source ? { address_source: customer.address_source } : {}),
          taxability_override: customer.taxability_override, tax_ids: customer.tax_ids },
        ...(reversal.ship_from_details ? { ship_from_details: reversal.ship_from_details } : {}),
        ...(shipping?.amount ? { shipping_cost: { amount: -shipping.amount, tax_behavior: shipping.tax_behavior, tax_code: shipping.tax_code } } : {}),
        // Stripe accepts a historical tax date for 31 days. Outside that window the amount check still protects the books.
        ...(Date.now() / 1000 - reversal.tax_date < 31 * 86400 ? { tax_date: reversal.tax_date } : {}),
      } as Stripe.Tax.CalculationCreateParams;
      const calculation = await stripe.tax.calculations.create(params, { idempotencyKey: `${idempotencyKey}-calculation`, ...request(options) });
      if (!calculation.id || calculation.amount_total !== amountMinor || calculation.tax_amount_exclusive + calculation.tax_amount_inclusive !== tax) {
        throw new TaxReconciliationError(`Stripe Tax cannot reproduce the ${amountMinor} gross and ${tax} tax reversed by ${reversalId}; reconciliation required`);
      }
      return stripe.tax.transactions.createFromCalculation({ calculation: calculation.id, reference }, { idempotencyKey, ...request(options) });
    },
    retrieveTaxTransaction: async (id, options) => {
      try {
        const stripe = await getStripe();
        const sale = await stripe.tax.transactions.retrieve(id, undefined, request(options));
        const lines: { amount: number; amount_tax: number; tax_behavior: string }[] = sale.shipping_cost ? [sale.shipping_cost] : [];
        for await (const line of stripe.tax.transactions.listLineItems(id, { limit: 100 }, request(options))) lines.push(line);
        // An exclusive line's amount leaves its tax out; an inclusive one's holds it.
        const gross = sumMinor(lines.map((l) => fromStripeAmount(l.tax_behavior === "exclusive" ? l.amount + l.amount_tax : l.amount, sale.currency.toUpperCase())));
        const tax = sumMinor(lines.map((l) => fromStripeAmount(l.amount_tax, sale.currency.toUpperCase())));
        return { id: sale.id, type: sale.type === "reversal" ? "reversal" : "transaction", originalTransaction: sale.reversal?.original_transaction ?? null, currency: sale.currency, grossMinor: gross, taxMinor: tax };
      } catch (error) {
        if ((error as { code?: string })?.code === "resource_missing") return null;
        throw error;
      }
    },
    retrieveTaxTransactionLines: async (id, options) => {
      const tx = await (await getStripe()).tax.transactions.retrieve(id, { expand: ["line_items"] }, request(options));
      return {
        id: tx.id,
        type: tx.type,
        originalTransaction: tx.reversal?.original_transaction ?? null,
        lineItems: (tx.line_items?.data ?? []).map((l) => ({ amount: l.amount, amountTax: l.amount_tax, reference: l.reference })),
        shippingAmountTax: tx.shipping_cost?.amount_tax ?? null,
      };
    },
    createCoupon: async (params, idempotencyKey, options) => (await getStripe()).coupons.create(params, { idempotencyKey, ...request(options) }),
    createProduct: async (params, idempotencyKey, options) => ({ id: (await (await getStripe()).products.create(params, { idempotencyKey, ...request(options) })).id }),
    // Per-request options are the third argument (params second); list and create take them second. See stripe-node's "Passing Options".
    deleteCoupon: async (id, options) => { await (await getStripe()).coupons.del(id, undefined, request(options)); },
    createSession: async (params, idempotencyKey, options) => (await getStripe()).checkout.sessions.create(params, { idempotencyKey, ...request(options) }),
    expireSession: async (id, options) => { await (await getStripe()).checkout.sessions.expire(id, undefined, request(options)); },
    retrieveSession: async (id, options, params) => (await getStripe()).checkout.sessions.retrieve(id, params, request(options)),
    listSessions: (params, options) => lazyList((stripe) => stripe.checkout.sessions.list(params, request(options))),
    retrieveInvoice: async (id, options) => (await getStripe()).invoices.retrieve(id, undefined, request(options)),
    payInvoice: async (id, idempotencyKey, options) => {
      const paid = await (await getStripe()).invoices.pay(id, undefined, { idempotencyKey, ...request(options) });
      return { id: paid.id!, status: paid.status };
    },
    listInvoiceLineItems: (id, options) => lazyList((stripe) => stripe.invoices.listLineItems(id, { limit: 100 }, request(options))),
    listCharges: (params, options) => lazyList((stripe) => stripe.charges.list(params, request(options))),
    uploadEvidence: async ({ bytes, filename, mimeType }, idempotencyKey, options) => (await getStripe()).files.create({
      purpose: "dispute_evidence", file: { data: Buffer.from(bytes), name: filename, type: mimeType },
    }, { ...request(options), idempotencyKey }),
    updateDispute: async (id, evidence, idempotencyKey, options) => (await getStripe()).disputes.update(id, { evidence, submit: true }, { ...request(options), idempotencyKey }),
    retrieveDispute: async (id, options) => (await getStripe()).disputes.retrieve(id, {}, request(options)),
    listDisputes: (params, options) => lazyList((stripe) => stripe.disputes.list(params, request(options))),
    listRefunds: (params, options) => lazyList((stripe) => stripe.refunds.list(params, request(options))),
    listInvoicePayments: (params, options) => lazyList((stripe) => stripe.invoicePayments.list(params, request(options))),
    listSessionLineItems: (id, options) => lazyList((stripe) => stripe.checkout.sessions.listLineItems(id, { limit: 100 }, request(options))),
    createRefund: async (params, idempotencyKey, options) => (await getStripe()).refunds.create(params, { idempotencyKey, ...request(options) }),
    async retrievePaymentMethod(id, options) {
      try {
        const pm = await (await getStripe()).paymentMethods.retrieve(id, undefined, request(options));
        if (pm.type !== "card" || !pm.card) return null;
        const { brand, last4, exp_month, exp_year } = pm.card;
        return {
          id: pm.id, type: "card", customer: typeof pm.customer === "string" ? pm.customer : pm.customer?.id ?? null,
          card: { brand, last4, exp_month, exp_year }, billing_details: { name: pm.billing_details?.name ?? null },
        };
      } catch (error) {
        if ((error as { statusCode?: number })?.statusCode === 404) return null;
        throw error;
      }
    },
    retrieveSubscription: async (id, options) => (await getStripe()).subscriptions.retrieve(id, undefined, request(options)),
    listSubscriptionItems: (subscriptionId, options) => lazyList((stripe) => stripe.subscriptionItems.list({ subscription: subscriptionId, limit: 100, expand: ["data.price.product"] }, request(options))),
    cancelSubscription: async (id, idempotencyKey, options) => (await getStripe()).subscriptions.cancel(id, undefined, { idempotencyKey, ...request(options) }),
    customerTaxAddress: async (customerId, paymentMethodId, options) => {
      const stripe = await getStripe();
      const customer = await stripe.customers.retrieve(customerId, undefined, request(options));
      if (!customer.deleted) {
        const shipping = placed(customer.shipping?.address);
        if (shipping) return { source: "shipping", address: shipping };
        const own = placed(customer.address);
        if (own) return { source: "address", address: own };
      }
      if (!paymentMethodId) return null;
      const card = placed((await stripe.paymentMethods.retrieve(paymentMethodId, undefined, request(options))).billing_details?.address);
      return card ? { source: "payment_method", address: card } : null;
    },
    createSubscription: async (params, idempotencyKey, options) => (await getStripe()).subscriptions.create(params, { idempotencyKey, ...request(options) }),
    updateSubscription: async (id, params, idempotencyKey, options) => (await getStripe()).subscriptions.update(id, params, { idempotencyKey, ...request(options) }),
    createPaymentIntent: async (params, idempotencyKey, options) => {
      const pi = await (await getStripe()).paymentIntents.create(params, { idempotencyKey, ...request(options) });
      return { id: pi.id, status: pi.status, amount: pi.amount, currency: pi.currency, client_secret: pi.client_secret };
    },
    retrievePaymentIntent: async (id, options) => {
      const pi = await (await getStripe()).paymentIntents.retrieve(id, { expand: ["latest_charge"] }, request(options));
      const strId = (v: string | { id: string } | null | undefined) => (typeof v === "string" ? v : v?.id ?? null);
      const e = pi.last_payment_error;
      return { id: pi.id, livemode: pi.livemode, status: pi.status, customer: strId(pi.customer), payment_method: strId(pi.payment_method), latest_charge: strId(pi.latest_charge),
        amount: pi.amount, amount_capturable: pi.amount_capturable, amount_received: pi.amount_received, currency: pi.currency, created: pi.created,
        capture_before: typeof pi.latest_charge === "object" ? pi.latest_charge?.payment_method_details?.card?.capture_before : undefined,
        metadata: pi.metadata ?? {}, last_payment_error: e ? { code: e.code ?? null, decline_code: e.decline_code ?? null, message: e.message ?? null } : null };
    },
    capturePaymentIntent: async (id, params, idempotencyKey, options) =>
      intentDetails(await (await getStripe()).paymentIntents.capture(id, params, { idempotencyKey, ...request(options) })),
    cancelPaymentIntent: async (id, idempotencyKey, options) =>
      intentDetails(await (await getStripe()).paymentIntents.cancel(id, undefined, { idempotencyKey, ...request(options) })),
    findPaymentIntent: async (attemptId, options) => {
      const found = await (await getStripe()).paymentIntents.search({ query: `metadata['attempt_id']:'${attemptId.replace(/[^0-9a-f-]/gi, "")}'`, limit: 1 }, request(options));
      const pi = found.data[0];
      if (!pi) return null;
      const chargeId = typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id ?? null;
      return { id: pi.id, status: pi.status, amount: pi.amount, amountReceived: pi.amount_received, currency: pi.currency, chargeId, clientSecret: null };
    },
    confirmPaymentIntent: async (params, idempotencyKey, options) => {
      const paymentMethodData: Record<string, unknown> | undefined = params.sharedPaymentGrantedToken
        ? { shared_payment_granted_token: params.sharedPaymentGrantedToken }
        : params.cardToken
          ? { type: "card", card: { token: params.cardToken } }
          : undefined;
      const body: Record<string, unknown> = {
        amount: params.amount,
        currency: params.currency.toLowerCase(),
        confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: "never" },
        metadata: params.metadata,
        ...(params.paymentMethod ? { payment_method: params.paymentMethod } : {}),
        ...(paymentMethodData ? { payment_method_data: paymentMethodData } : {}),
        ...(params.receiptEmail ? { receipt_email: params.receiptEmail } : {}),
        ...(params.shipping ? { shipping: params.shipping } : {}),
      };
      const reqOpts = {
        idempotencyKey,
        ...(params.sharedPaymentGrantedToken ? { apiVersion: STRIPE_SPT_API_VERSION } : {}),
        ...request(options),
      };
      try {
        const pi = await (await getStripe()).paymentIntents.create(body as unknown as Stripe.PaymentIntentCreateParams, reqOpts);
        const chargeId = typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id ?? null;
        return {
          id: pi.id,
          status: pi.status,
          amount: pi.amount,
          amountReceived: pi.amount_received,
          currency: pi.currency,
          chargeId,
          clientSecret: pi.client_secret,
        };
      } catch (error) {
        const e = error as { type?: string; code?: string; decline_code?: string; message?: string; payment_intent?: { id?: string; status?: string } };
        if (e.type === "StripeCardError" || e.code === "card_declined" || e.code === "expired_card" || e.code === "insufficient_funds" || e.code === "shared_payment_token_expired" || e.code === "shared_payment_token_exceeded") {
          return {
            id: e.payment_intent?.id ?? "",
            status: "failed",
            amount: params.amount,
            amountReceived: 0,
            currency: params.currency.toLowerCase(),
            chargeId: null,
            clientSecret: null,
            declineCode: e.decline_code ?? e.code ?? "payment_declined",
            errorMessage: e.message ?? "Payment was declined.",
          };
        }
        throw error;
      }
    },
  };
}

const WEBHOOK_TOLERANCE_SECONDS = 300;

function webhookSignatureError(message: string): Error & { type: string } {
  return Object.assign(new Error(message), {
    name: "StripeSignatureVerificationError",
    type: "StripeSignatureVerificationError",
  });
}

/** Verifies `Stripe-Signature` over the exact request body. Throws when the signature is wrong or too old. */
export const verifyEvent = (rawBody: string | Buffer, signature: string, secret: string): StripeEvent => {
  if (!secret || !secret.trim()) {
    throw webhookSignatureError("No webhook secret value was provided. It should start with `whsec_`");
  }
  if (!rawBody || (typeof rawBody !== "string" && !Buffer.isBuffer(rawBody))) {
    throw webhookSignatureError("No webhook payload was provided.");
  }
  if (!signature || typeof signature !== "string") {
    throw webhookSignatureError("No stripe-signature header value was provided.");
  }
  let timestamp = -1;
  const signatures: string[] = [];
  for (const item of signature.split(",")) {
    const idx = item.indexOf("=");
    if (idx <= 0) continue;
    const key = item.slice(0, idx).trim();
    const value = item.slice(idx + 1).trim();
    if (key === "t") {
      const parsed = Number.parseInt(value, 10);
      if (!Number.isNaN(parsed) && String(parsed) === value) timestamp = parsed;
    } else if (key === "v1" && value) {
      signatures.push(value);
    }
  }
  if (timestamp === -1) {
    throw webhookSignatureError("Unable to extract timestamp and signatures from header");
  }
  if (signatures.length === 0) {
    throw webhookSignatureError("No signatures found with expected scheme");
  }
  const payload = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest();
  const matched = signatures.some((sig) => {
    if (sig.length !== expected.length * 2 || !/^[0-9a-f]+$/i.test(sig)) return false;
    return timingSafeEqual(Buffer.from(sig, "hex"), expected);
  });
  if (!matched) {
    throw webhookSignatureError("No signatures found matching the expected signature for payload.");
  }
  if (Math.floor(Date.now() / 1000) - timestamp > WEBHOOK_TOLERANCE_SECONDS) {
    throw webhookSignatureError("Timestamp outside the tolerance zone");
  }
  const parsed = JSON.parse(payload) as Record<string, unknown> | null;
  if (parsed && parsed.object === "v2.core.event") {
    throw new Error("You passed a thin event notification to a function that expects a webhook. Use the corresponding EventNotification method instead.");
  }
  return parsed as unknown as StripeEvent;
};

/** Signs a payload the way Stripe does. Tests use it to deliver events without Stripe. */
export const signPayload = (payload: string, secret: string): string => {
  const timestamp = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${sig}`;
};

export function stripeConnectOAuth(secretKey: string): import("../payments/stripe-connect.ts").ConnectOAuth {
  let client: Promise<Stripe> | undefined;
  const getStripe = () => client ??= loadStripe().then((StripeCtor) => new StripeCtor(secretKey, { maxNetworkRetries: 0 }));
  return {
    token: async input => (await getStripe()).oauth.token(input),
    retrieve: async (id, options) => (await getStripe()).accounts.retrieve(id, {}, options),
    deauthorize: async input => (await getStripe()).oauth.deauthorize(input),
  };
}
