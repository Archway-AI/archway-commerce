// What a shopper paid with, for the thank-you page: read from the stored `charge.succeeded` event of the order's payment intent (db/0014_charge_lookup.sql),
// or, when none is stored, from one short read of Stripe.
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { assertStripeRoute } from "../payments/events.ts";
import type { OrderRow } from "../orders/common.ts";
import { providerEvents } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import type Stripe from "stripe";
import type { CallOptions, StripePort } from "./stripe.ts";

/**
 * `card` has a brand and last four, and the wallet it was paid through (`apple_pay`, `google_pay`, `link`) when there was one. A bank debit
 * (`sepa_debit`, `us_bank_account`, `bacs_debit`, `acss_debit`, `au_becs_debit`) has the account's last four; any other Stripe method type
 * (`klarna`, `ideal`, `pix`) is named by its type only.
 */
export type PaymentMethod = { type: string; brand?: string | null; last4?: string; wallet?: string };

/** The bank debits whose details carry the account's last four digits (docs.stripe.com/api/charges/object#charge_object-payment_method_details). */
const DEBITS = ["sepa_debit", "us_bank_account", "bacs_debit", "acss_debit", "au_becs_debit"] as const;
type ChargeDetails = {
  payment_method_details?: ({ type?: string; card?: { brand?: string | null; last4?: string | null; wallet?: { type?: string | null } | null } | null }
    & { [K in (typeof DEBITS)[number]]?: { last4?: string | null } | null }) | null;
  metadata?: { org_id?: string } | null;
};

/**
 * The method of the order's successful charge, or null when no such event is stored (a paid order made before charges were stored, say). A charge
 * of the order's own payment intent is the order's even with no shop metadata (Stripe ids are unique, and the webhook kept it as this shop's by that
 * intent: chargeIsOurs); a charge that names another org is never ours.
 */
export async function loadPaymentMethod(db: Db, orgId: string, paymentIntentId: string | null, route?: Partial<Pick<OrderRow, "providerAccountId" | "merchantAccountId">>): Promise<PaymentMethod | null> {
  if (!paymentIntentId) return null;
  const [row] = await db.select({ charge: sql<ChargeDetails>`${providerEvents.payload} #> '{data,object}'` }).from(providerEvents).where(and(
    eq(providerEvents.orgId, orgId), eq(providerEvents.type, "charge.succeeded"), eq(providerEvents.provider, "stripe"),
    route?.providerAccountId ? eq(providerEvents.providerAccountId, route.providerAccountId) : undefined,
    route?.merchantAccountId ? eq(providerEvents.merchantAccountId, route.merchantAccountId) : undefined,
    sql`(${providerEvents.providerPaymentId} = ${paymentIntentId} or (${providerEvents.providerPaymentId} is null
      and ${providerEvents.payload} #>> '{data,object,payment_intent}' = ${paymentIntentId}))`,
    sql`coalesce(${providerEvents.payload} #>> '{data,object,metadata,org_id}', ${orgId}) = ${orgId}`, // a charge of another app or org on the same Stripe account is not ours
  )).orderBy(desc(providerEvents.receivedAt)).limit(1);
  return methodOf(row?.charge);
}

function methodOf(charge: ChargeDetails | undefined): PaymentMethod | null {
  const details = charge?.payment_method_details;
  if (!details?.type) return null;
  if (details.type === "card" && details.card?.last4) {
    const wallet = details.card.wallet?.type;
    return { type: "card", brand: details.card.brand, last4: details.card.last4, ...(wallet ? { wallet } : {}) };
  }
  const debit = DEBITS.find((type) => type === details.type);
  const last4 = debit ? details[debit]?.last4 : null;
  return { type: details.type, ...(last4 ? { last4 } : {}) };
}

/**
 * The whole read of Stripe for one order (its invoice's payments and the charges together): one deadline and a few records, no retry. The
 * thank-you page waits on it. Stripe's list iterator asks for a next page only when it is read past the last record, so stopping at the record
 * limit stops the pages too.
 */
const READ_LIMIT = { ms: 1_500, records: 5 };
type Budget = { until: number; records: number };
class ReadDeadline extends Error { override name = "TimeoutError"; }

/** The first record of a Stripe list that `wanted` takes, read within the budget. Each record read spends one; none is read past the deadline. */
async function firstWithin<T>(budget: Budget, list: (options: CallOptions, limit: number) => AsyncIterable<T>, wanted: (item: T) => boolean): Promise<T | null> {
  if (budget.records <= 0) return null;
  const iterator = list({ timeoutMs: Math.max(1, budget.until - Date.now()), retries: 0 }, budget.records)[Symbol.asyncIterator]();
  try {
    while (budget.records > 0) {
      const step = await beforeDeadline(budget, iterator.next());
      if (step.done) return null;
      budget.records--;
      if (wanted(step.value)) return step.value;
    }
    return null;
  } finally {
    // Not awaited: a page still on its way would hold the read past its deadline.
    void Promise.resolve(iterator.return?.()).catch(() => {});
  }
}

function beforeDeadline<T>(budget: Budget, step: Promise<T>): Promise<T> {
  step.catch(() => {}); // a page that comes back failed after the deadline is nobody's error
  const left = budget.until - Date.now();
  if (left <= 0) return Promise.reject(new ReadDeadline("The read of Stripe ran out of time"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ReadDeadline("The read of Stripe ran out of time")), left); });
  return Promise.race([step, deadline]).finally(() => clearTimeout(timer));
}

/**
 * What a read of Stripe found, by `${orgId}:${orderId}`, so a page reloaded or left open asks Stripe at most once per TTL (status-reconcile.ts has
 * the same concern). A card is kept longer than "none found" or a failed read, which a later charge.succeeded or a recovered Stripe may change.
 * In this process's memory only, and capped: a Map iterates in insertion order, so the first key is the oldest.
 */
const READ_TTL_MS = { found: 10 * 60_000, none: 60_000 };
const READ_CAP = 5_000;
const reads = new Map<string, { method: PaymentMethod | null; until: number }>();
/** A read still on its way, by the same key: a second view of the order meanwhile waits for it instead of reading Stripe again. */
const reading = new Map<string, Promise<PaymentMethod | null>>();
function remember(key: string, method: PaymentMethod | null): PaymentMethod | null {
  reads.delete(key);
  reads.set(key, { method, until: Date.now() + (method ? READ_TTL_MS.found : READ_TTL_MS.none) });
  while (reads.size > READ_CAP) reads.delete(reads.keys().next().value!);
  return method;
}

type StoredMethodPayload = {
  payment_method_details?: ChargeDetails["payment_method_details"];
  method?: string | null;
  cardType?: string | null;
  brand?: string | null;
  last4?: string | null;
  payment?: { method?: string | null; cardType?: string | null; brand?: string | null; last4?: string | null } | null;
};

async function loadBraintreePaymentMethod(
  db: Db,
  orgId: string,
  paymentId: string,
  route?: Partial<Pick<OrderRow, "providerAccountId" | "merchantAccountId">>,
): Promise<PaymentMethod | null> {
  const [row] = await db.select({ payload: providerEvents.payload }).from(providerEvents).where(and(
    eq(providerEvents.orgId, orgId),
    eq(providerEvents.provider, "braintree"),
    eq(providerEvents.providerPaymentId, paymentId),
    route?.providerAccountId ? eq(providerEvents.providerAccountId, route.providerAccountId) : undefined,
    route?.merchantAccountId ? eq(providerEvents.merchantAccountId, route.merchantAccountId) : undefined,
  )).orderBy(desc(providerEvents.receivedAt)).limit(1);
  const data = (row?.payload && typeof row.payload === "object" ? row.payload : null) as StoredMethodPayload | null;
  if (!data) return null;
  if (data.payment_method_details) return methodOf({ payment_method_details: data.payment_method_details });
  const source = data.payment && typeof data.payment === "object" ? data.payment : data;
  const method = typeof source.method === "string" ? source.method.trim().toLowerCase() : "";
  if (method === "paypal" || method === "venmo") return { type: method };
  const brand = typeof source.brand === "string" ? source.brand.trim().toLowerCase()
    : typeof source.cardType === "string" ? source.cardType.trim().toLowerCase() : "";
  const last4 = typeof source.last4 === "string" && /^\d{4}$/.test(source.last4.trim()) ? source.last4.trim() : undefined;
  if (brand || last4) return { type: "card", ...(brand ? { brand } : {}), ...(last4 ? { last4 } : {}) };
  return null;
}

/**
 * The method a paid order was paid with: the stored charge, else one read of Stripe. A subscription's first order has no payment intent of its
 * own (Stripe takes its payment through the first invoice), so its intent is the invoice's paid payment's. Null when Stripe does not answer in
 * time, has no succeeded charge, or its charge names another org: the page then shows the amount alone.
 */
export async function orderPaymentMethod(db: Db, stripe: StripePort | undefined, order:
  Pick<OrderRow, "id" | "orgId" | "stripePaymentIntentId" | "stripeInvoiceId"> &
  Partial<Pick<OrderRow, "paymentProvider" | "providerAccountId" | "merchantAccountId" | "providerPaymentId" | "providerInvoiceId">>,
): Promise<PaymentMethod | null> {
  if (order.paymentProvider && order.paymentProvider !== "stripe") {
    if (!order.providerPaymentId) return null;
    if (order.paymentProvider === "paypal") return { type: "paypal" };
    if (order.paymentProvider === "braintree") {
      return (await loadBraintreePaymentMethod(db, order.orgId, order.providerPaymentId, order)) ?? { type: "braintree" };
    }
    return null;
  }
  // Legacy billing can attach an invoice after placement while clearing the original intent.
  const stripePaymentIntentId = !order.paymentProvider && order.stripeInvoiceId && !order.providerInvoiceId
    ? order.stripePaymentIntentId : order.providerPaymentId ?? order.stripePaymentIntentId;
  const stripeInvoiceId = order.providerInvoiceId ?? order.stripeInvoiceId;
  const stored = await loadPaymentMethod(db, order.orgId, stripePaymentIntentId, order);
  if (stored || !stripe) return stored;
  try {
    await assertStripeRoute(db, order.orgId, order);
  } catch {
    return null;
  }
  const key = `${order.orgId}:${order.id}:${order.merchantAccountId ?? ""}`;
  const kept = reads.get(key);
  if (kept && kept.until > Date.now()) return kept.method;
  const pending = reading.get(key);
  if (pending) return pending;
  const read = readStripe(stripe, { ...order, stripePaymentIntentId, stripeInvoiceId }).then((method) => remember(key, method)).finally(() => reading.delete(key));
  reading.set(key, read);
  return read;
}

async function readStripe(stripe: StripePort, order: { id: string; orgId: string; stripePaymentIntentId: string | null; stripeInvoiceId: string | null }): Promise<PaymentMethod | null> {
  const budget: Budget = { until: Date.now() + READ_LIMIT.ms, records: READ_LIMIT.records };
  try {
    const intent = order.stripePaymentIntentId ?? (order.stripeInvoiceId ? await invoiceIntent(stripe, budget, order.stripeInvoiceId) : null);
    if (!intent) return null;
    const charge = await firstWithin(budget, (options, limit) => stripe.listCharges({ payment_intent: intent, limit }, options), (c) => {
      const named = c.metadata?.org_id;
      return c.status === "succeeded" && (!named || named === order.orgId);
    });
    return charge ? methodOf(charge) : null;
  } catch (error) {
    // Never the provider's message: a card error's can name the cardholder, their address and the card's digits. The order's id correlates.
    logger.warn("thanks.payment_method_read_failed", { orgId: order.orgId, orderId: order.id, category: failureOf(error) });
    return null;
  }
}

type ReadFailure = "timeout" | "rate_limited" | "not_found" | "provider_error" | "other";
function failureOf(error: unknown): ReadFailure {
  const e = (typeof error === "object" && error ? error : {}) as { name?: unknown; type?: unknown; statusCode?: unknown; code?: unknown };
  if (e.name === "TimeoutError" || e.name === "AbortError") return "timeout";
  if (e.statusCode === 429 || e.type === "StripeRateLimitError") return "rate_limited";
  if (e.statusCode === 404 || e.code === "resource_missing") return "not_found";
  if (typeof e.statusCode === "number" || (typeof e.type === "string" && e.type.startsWith("Stripe"))) return "provider_error";
  return "other";
}

async function invoiceIntent(stripe: StripePort, budget: Budget, invoice: string): Promise<string | null> {
  const intentOf = (payment: Stripe.InvoicePayment) => {
    const intent = payment.payment?.type === "payment_intent" ? payment.payment.payment_intent : null;
    return intent ? (typeof intent === "string" ? intent : intent.id) : null;
  };
  const payment = await firstWithin(budget, (options, limit) => stripe.listInvoicePayments({ invoice, status: "paid", limit }, options), (p) => !!intentOf(p));
  return payment ? intentOf(payment) : null;
}

const BRANDS: Record<string, string> = { visa: "Visa", mastercard: "Mastercard", amex: "American Express", american_express: "American Express", discover: "Discover", diners: "Diners Club", jcb: "JCB", unionpay: "UnionPay", cartes_bancaires: "Cartes Bancaires", eftpos_au: "EFTPOS" };
/** Stripe's `card.wallet.type` values (docs.stripe.com/api/charges/object#charge_object-payment_method_details-card-wallet-type). */
const WALLETS: Record<string, string> = { apple_pay: "Apple Pay", google_pay: "Google Pay", link: "Link", samsung_pay: "Samsung Pay", amex_express_checkout: "Amex Express Checkout", masterpass: "Masterpass", visa_checkout: "Visa Checkout" };
/** Stripe's payment method types, as the method's own brand writes its name. */
const TYPES: Record<string, string> = {
  us_bank_account: "US bank account", acss_debit: "Pre-authorized debit", sepa_debit: "SEPA Direct Debit", bacs_debit: "Bacs Direct Debit", au_becs_debit: "BECS Direct Debit",
  paypal: "PayPal", braintree: "Braintree", venmo: "Venmo", klarna: "Klarna", afterpay_clearpay: "Afterpay", affirm: "Affirm", zip: "Zip", link: "Link", cashapp: "Cash App Pay", amazon_pay: "Amazon Pay",
  revolut_pay: "Revolut Pay", mobilepay: "MobilePay", twint: "TWINT", swish: "Swish", alipay: "Alipay", wechat_pay: "WeChat Pay", grabpay: "GrabPay",
  ideal: "iDEAL", bancontact: "Bancontact", eps: "EPS", p24: "Przelewy24", blik: "BLIK", multibanco: "Multibanco",
  pix: "Pix", boleto: "Boleto", oxxo: "OXXO", konbini: "Konbini", promptpay: "PromptPay", paynow: "PayNow", fpx: "FPX",
};
const words = (value: string) => value.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/**
 * "Visa ending in 4242", "Apple Pay (Visa ending in 4242)" for a card paid through a wallet, "Card ending in 4242" for a brand we do not name,
 * "SEPA Direct Debit ending in 3000" for a bank debit, "Klarna" or "Pix" for another method.
 */
export function describePaymentMethod(method: PaymentMethod): string {
  if (method.type === "card") {
    const normalized = method.brand?.replace(/\s+/g, "_");
    const brand = normalized && normalized !== "unknown" ? (BRANDS[normalized] ?? words(method.brand!)) : "Card";
    const card = method.last4 ? `${brand} ending in ${method.last4}` : brand;
    return method.wallet ? `${WALLETS[method.wallet] ?? words(method.wallet)} (${card})` : card;
  }
  const name = TYPES[method.type] ?? words(method.type);
  return method.last4 ? `${name} ending in ${method.last4}` : name;
}
