// Shared fixtures for the checkout and webhook tests: a throwaway database built from db/*.sql, a small shop, carts made through
// the real cart code, a fake Stripe, and Stripe-shaped event payloads. Not imported by production code.
import { createHash, randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import pg from "pg";
import type Stripe from "stripe";
import { databaseAt, ensureTemplate } from "../../scripts/lib/test-templates.ts";
import { writeCart } from "../cart/cart.ts";
import type { Ctx } from "../context.ts";
import { issueTokens } from "../customer/store.ts";
import { createDb, withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import type { Db } from "../db/client.ts";
import { checkouts, customerAccountClients, discountCodes, inventoryAdjustments, inventoryLevels, locations, orgs, products, shops, variants } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import type { CheckoutDeps } from "./config.ts";
import { checkoutOrigin } from "./origin.ts";
import type { RefundLike, SessionLike } from "./orders.ts";
import { checkoutRoutes } from "./routes.ts";
import { signPayload, TaxReconciliationError } from "./stripe.ts";
import type { CallOptions, CheckoutSession, ConfirmPaymentIntentParams, HistoricalTaxLine, HistoricalTaxSource, PaymentError, PaymentIntentResult, StripeEvent, StripePort, StripeTaxAddress, TaxTransactionRecord, TaxTransactionView } from "./stripe.ts";

// deliverEmails keys its suppression lookup by ARCHWAY_SECRETS_KEY and fails closed without it, so every test engine that sends mail has one.
process.env.ARCHWAY_SECRETS_KEY ??= randomBytes(32).toString("base64");

export const WEBHOOK_SECRET = "whsec_test_secret_for_unit_tests";

/** Fail immediately if the worker exits before reaching its gate. The caller releases the gate in finally. */
export async function waitForBarrier(signal: Promise<void>, operation: Promise<unknown>, label: string): Promise<void> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error(`Timed out waiting for ${label}`)), 10_000);
  try {
    await Promise.race([
      signal,
      operation.then(() => { throw new Error(`Operation finished before ${label}`); }),
      deadline.promise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A database of its own, named after DATABASE_URL's and dropped by `drop()`. It is copied from a template that holds db/*.sql (see
 * scripts/lib/test-templates.ts), so it costs a file copy, not 57 migration files. `seeded` copies the template that also holds the mock shop
 * catalogue (scripts/seed-mockshop.ts), the same database the seed script makes.
 */
export async function testDatabase(tag: string, opts: { seeded?: boolean } = {}) {
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:54417/commerce_ck)");
  const name = `${new URL(base).pathname.slice(1)}_${tag}_${process.pid}`;
  const at = (database: string) => databaseAt(base, database);
  const template = await ensureTemplate(base, opts.seeded ? "seeded" : "plain");
  const admin = new pg.Client({ connectionString: at("postgres") });
  const drop = () => admin.query(`drop database if exists "${name}" with (force)`);
  let created = false;
  try {
    await admin.connect();
    await drop();
    await admin.query(`create database "${name}" template "${template}"`);
    created = true;
    const { pool, db } = createDb(at(name), 10);
    const open = new Set<pg.PoolClient>();
    pool.on("connect", (client) => open.add(client));
    pool.on("remove", (client) => open.delete(client));
    const closePool = async () => {
      const drained = open.size === 0 ? Promise.resolve() : new Promise<void>((resolve) => {
        const timer = setTimeout(() => { pool.off("remove", check); resolve(); }, 5_000);
        timer.unref();
        const check = () => {
          if (open.size > 0) return;
          clearTimeout(timer);
          pool.off("remove", check);
          resolve();
        };
        pool.on("remove", check);
        check();
      });
      await pool.end();
      await drained;
    };
    return {
      db,
      pool,
      url: at(name),
      async drop() {
        try {
          await closePool();
        } finally {
          try { await drop(); }
          finally { await admin.end(); }
        }
      },
    };
  } catch (error) {
    try {
      if (created) await drop();
    } finally {
      await admin.end();
    }
    throw error;
  }
}

export type Shop = Awaited<ReturnType<typeof seedShop>>;

/**
 * One org with one shop (CAD, flat shipping), a location, two variants and three discount codes.
 * Variant A costs 20.00 and has `stockA` units; variant B costs 10.00 and has 10.
 */
export async function seedShop(db: Db, opts: { orgId?: string; flatShippingMinor?: bigint; stockA?: number; stockB?: number } = {}) {
  const orgId = opts.orgId ?? randomUUID();
  const locationId = randomUUIDv7();
  await db.insert(orgs).values({ id: orgId, name: "Test org" });
  await db.insert(shops).values({
    orgId, name: "Test shop", currency: "CAD", country: "CA", storefrontTokenSha256: createHash("sha256").update(randomBytes(8)).digest("hex"),
    flatShippingMinor: opts.flatShippingMinor ?? 500n,
  });
  await db.insert(locations).values({ orgId, id: locationId, name: "Warehouse", isDefault: true });
  const productId = randomUUIDv7();
  await db.insert(products).values({ orgId, id: productId, legacyId: 100n, handle: "tee", title: "Tee" });
  const make = async (title: string, legacyId: bigint, priceMinor: bigint, onHand: number) => {
    const id = randomUUIDv7();
    await db.insert(variants).values({ orgId, id, legacyId, productId, title, position: Number(legacyId), priceMinor, currency: "CAD" });
    await db.insert(inventoryLevels).values({ orgId, variantId: id, locationId, onHand });
    if (onHand !== 0) await db.insert(inventoryAdjustments).values({ orgId, id: randomUUIDv7(), variantId: id, locationId, onHandDelta: onHand, reason: "seed" });
    return { id, gid: `gid://shopify/ProductVariant/${legacyId}`, title };
  };
  const A = await make("Small", 11n, 2000n, opts.stockA ?? 1);
  const B = await make("Large", 12n, 1000n, opts.stockB ?? 10);
  const code = async (c: string, values: Partial<typeof discountCodes.$inferInsert>) =>
    db.insert(discountCodes).values({ orgId, id: randomUUIDv7(), code: c, kind: "percentage", percentOff: "10.00", ...values });
  await code("SAVE10", {});
  await code("FIVEOFF", { kind: "fixed_amount", percentOff: null, amountOffMinor: 500n, currency: "CAD", usageLimit: 1 });
  await code("FREE", { percentOff: "100.00" });
  const ctx: Ctx = { orgId, db, country: "CA", language: null };
  return { orgId, ctx, locationId, A, B };
}

export async function levelOf(db: Db, orgId: string, variantId: string) {
  const [level] = await db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId)));
  return level;
}

/** Updates a variant's on_hand in a test and writes the matching ledger delta so on_hand_equals_ledger keeps holding. */
export async function setTestOnHand(db: Db, orgId: string, variantId: string, locationId: string, onHand: number) {
  const [before] = await db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId)));
  await db.update(inventoryLevels).set({ onHand }).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId)));
  const delta = onHand - (before?.onHand ?? 0);
  if (delta !== 0) {
    await db.insert(inventoryAdjustments).values({ orgId, id: randomUUIDv7(), variantId, locationId, onHandDelta: delta, reason: "correction" });
  }
}
export async function usedCount(db: Db, orgId: string, code: string) {
  const { rows: [row] } = await db.execute<{ n: number }>(sql`
    select (d.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = d.org_id and s.discount_id = d.id), 0))::int as n
      from base.cm__discount_codes d
     where d.org_id = ${orgId} and d.code = ${code}`);
  return row.n;
}

/** A cart made through the real cart code. Returns the credentials the checkout URL carries. */
export async function newCart(shop: Shop, lines: { variant: { gid: string }; quantity: number; attributes?: { key: string; value: string }[] }[], discountCodes: string[] = [], email?: string, delivery?: Record<string, string>) {
  const { cart, userErrors } = await writeCart(shop.ctx, {
    kind: "create",
    input: {
      lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity, attributes: l.attributes })), discountCodes,
      buyerIdentity: email || delivery ? { ...(email ? { email } : {}), ...(delivery ? { deliveryAddressPreferences: [{ deliveryAddress: delivery }] } : {}) } : undefined,
    },
  });
  if (!cart) throw new Error(`cart was not created: ${JSON.stringify(userErrors)}`);
  return { token: cart.credentials.token, key: cart.credentials.key, id: cart.cart.id };
}

/** Stripe's `created` filter on a list of objects that have one (seconds): a number is an exact match, `{ gte, lte }` a range. An object with no `created` is kept. */
const inRange = <T extends { created?: number }>(list: T[], created: unknown): T[] => {
  if (created === undefined || created === null) return list;
  const range = typeof created === "number" ? { gte: created, lte: created } : (created as { gte?: number; gt?: number; lte?: number; lt?: number });
  return list.filter((o) => o.created === undefined
    || ((range.gte === undefined || o.created >= range.gte) && (range.gt === undefined || o.created > range.gt) && (range.lte === undefined || o.created <= range.lte) && (range.lt === undefined || o.created < range.lt)));
};

/**
 * What Stripe refuses in a session create because of its mode, as a 400 with nothing made. Each rule is from stripe-node 23.2.0's documentation of
 * SessionCreateParams, except `shipping_options`, whose refusal outside payment mode is Stripe's own answer in the L4 sandbox run (F1).
 */
function modeRefusal(params: Stripe.Checkout.SessionCreateParams): string | null {
  const mode = params.mode ?? "payment";
  if (params.allowed_payment_method_types && params.payment_method_configuration) {
    return "You cannot specify both allowed_payment_method_types and payment_method_configuration.";
  }
  const only = (field: keyof Stripe.Checkout.SessionCreateParams, modes: string[]) =>
    params[field] !== undefined && !modes.includes(mode) ? `${field} can only be used in ${modes.join(" or ")} mode.` : null;
  const prices = (params.line_items ?? []).map((item) => item.price_data);
  const recurring = prices.some((p) => p?.recurring);
  return only("shipping_options", ["payment"]) ?? only("payment_intent_data", ["payment"]) ?? only("invoice_creation", ["payment"])
    ?? only("customer_creation", ["payment", "setup"]) ?? only("subscription_data", ["subscription"]) ?? only("payment_method_collection", ["subscription"])
    ?? (mode === "payment" && recurring ? "You must use mode=subscription for a recurring price." : null)
    ?? (mode === "subscription" && prices.every((p) => p) && !recurring ? "A subscription mode session needs at least one recurring price." : null)
    // Like Stripe: a payment method configuration is named by its pmc_ id; any other value names no configuration.
    ?? (params.payment_method_configuration !== undefined && !/^pmc_[A-Za-z0-9]+$/.test(params.payment_method_configuration) ? `No such payment method configuration: '${params.payment_method_configuration}'` : null);
}

type FakeItem = { id: string; object: "subscription_item"; quantity: number; price: { id: string; product: string; unit_amount: number; currency: string; tax_behavior: string } };
/** A subscription as FakeStripe holds it: what `retrieveSubscription` answers, kept up to date by `updateSubscription` when its items are known. */
export type FakeSubscription = Record<string, unknown> & { items?: { object: "list"; data: FakeItem[]; has_more: boolean }; discounts?: { coupon: string }[]; pause_collection?: unknown; trial_end?: number | null };

/** Stripe's limits on a classic-billing subscription: 20 items on it, and 20 entries in one update's `items`; a retrieve embeds the first 10 items. */
export const FAKE_STRIPE_MAX_ITEMS = 20;
const EMBEDDED_ITEMS = 10;
/** Stripe's limit on a trial: two years. */
const FAKE_STRIPE_MAX_TRIAL_SECONDS = 730 * 86_400;
const invalidRequest = (message: string) => Object.assign(new Error(message), { type: "StripeInvalidRequestError", statusCode: 400 });
const noSuchSubscription = (id: string) => Object.assign(new Error(`No such subscription: '${id}'`), { code: "resource_missing", type: "StripeInvalidRequestError", statusCode: 404 });
const timedOut = () => Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
const idempotencyError = (key: string) => Object.assign(new Error(`Keys for idempotent requests can only be used with the same parameters they were first used with (${key})`),
  { type: "StripeIdempotencyError", statusCode: 400 });
/** Parameters as Stripe compares them for an idempotency key: the same keys and values, whatever their order. */
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x));

/**
 * What an update does to the subscription Stripe holds: an entry with an id and `deleted` takes that item off; one with an id and a `price_data` or a
 * quantity changes that item in place (it keeps its id); one with a `price_data` and no id adds an item. `discounts` ("" for none) and
 * `pause_collection` ("" for none) are replaced. An update of more than 20 entries, or one that would leave more than 20 items, is refused whole
 * (a 400, nothing changes), as Stripe refuses one. `trial_end` is a second in Stripe's future (`now`), at most 730 days away, or the whole update is
 * refused: the subscription is then trialing, and its period ends with the trial. A cancelled subscription takes none of these.
 */
function applySubscriptionUpdate(sub: FakeSubscription, params: Stripe.SubscriptionUpdateParams, n: number, now: number) {
  if (sub.status === "canceled") throw invalidRequest("A canceled subscription can only update its cancellation_details and metadata.");
  const trialEnd = params.trial_end;
  if (typeof trialEnd === "number") {
    if (!Number.isInteger(trialEnd)) throw invalidRequest(`Invalid integer: ${trialEnd}`);
    if (trialEnd <= now) throw invalidRequest("Invalid timestamp: must be an integer Unix timestamp in the future.");
    if (trialEnd > now + FAKE_STRIPE_MAX_TRIAL_SECONDS) throw invalidRequest("Invalid timestamp: trial_end can be at most 730 days in the future.");
  }
  if (params.items && params.items.length > FAKE_STRIPE_MAX_ITEMS) throw invalidRequest(`An update takes at most ${FAKE_STRIPE_MAX_ITEMS} items (${params.items.length} were sent)`);
  if (params.items && sub.items) {
    const priceOf = (p: NonNullable<Stripe.SubscriptionUpdateParams.Item["price_data"]>, at: number) =>
      ({ id: `price_update_${n}_${at}`, product: p.product, unit_amount: Number(p.unit_amount), currency: p.currency, tax_behavior: p.tax_behavior ?? "unspecified" });
    let data = [...sub.items.data];
    for (const [at, i] of params.items.entries()) {
      if (i.id) {
        if (!data.some((d) => d.id === i.id)) throw invalidRequest(`No such subscription item: '${i.id}'`);
        if (i.deleted) data = data.filter((d) => d.id !== i.id);
        else data = data.map((d) => (d.id === i.id ? { ...d, quantity: i.quantity ?? d.quantity, ...(i.price_data ? { price: priceOf(i.price_data, at) } : {}) } : d));
      } else if (i.price_data) {
        data.push({ id: `si_update_${n}_${at}`, object: "subscription_item" as const, quantity: i.quantity ?? 1, price: priceOf(i.price_data, at) });
      }
    }
    if (data.length > FAKE_STRIPE_MAX_ITEMS) throw invalidRequest(`A subscription can have at most ${FAKE_STRIPE_MAX_ITEMS} items (this update leaves ${data.length})`);
    sub.items = { ...sub.items, data };
  }
  if (params.discounts !== undefined) sub.discounts = !params.discounts ? [] : params.discounts.map((d) => ({ coupon: String(d.coupon) }));
  if (params.pause_collection !== undefined) sub.pause_collection = params.pause_collection === "" ? null : params.pause_collection;
  if (typeof trialEnd === "number") Object.assign(sub, { trial_end: trialEnd, status: "trialing", current_period_end: trialEnd });
}

/** A Stripe that remembers what it was asked and can be told to fail or to report a session as paid. */
/** An address as Stripe holds it on a customer or a card: only the parts Stripe Tax places it by. */
export type FakeStripeAddress = StripeTaxAddress["address"];

export class FakeStripe implements StripePort {
  /** `created` is Stripe's `created` (seconds since the epoch): when the session was made. A test may move it back. */
  sessions = new Map<string, { params: Parameters<StripePort["createSession"]>[0]; status: "open" | "complete" | "expired"; key: string; client_secret: string | null; paymentStatus?: CheckoutSession["payment_status"]; created: number }>();
  /** The refunds `listRefunds` returns, by charge id. A charge not listed has none. */
  refundsByCharge = new Map<string, { id: string; amount: number; status?: string | null; reason?: string | null; created?: number }[]>();
  /** Every charge id `listRefunds` was asked about. */
  refundListCalls: string[] = [];
  failListRefunds = false;
  /** Every refund `createRefund` was asked for, with its idempotency key. A key seen before returns the first refund and is not recorded again, as Stripe does. */
  refundCalls: { params: Parameters<StripePort["createRefund"]>[0]; key: string; id: string }[] = [];
  failCreateRefund = false;
  /** Makes `retrieveSession` fail, as when Stripe is unreachable. */
  failRetrieve = false;
  taxCalls: Stripe.Tax.CalculationCreateParams[] = [];
  /** Each `taxcalc-` calculation's lines, by reference: what a sale recorded from it holds. */
  calculationLines = new Map<string, Map<string, { amount: number; tax: number }>>();
  taxAmount = 0;
  /** When set, a calculation's tax is this many basis points of its lines and shipping (rounded to the minor unit), as a real rate would be; `taxAmount` is the fixed tax otherwise. */
  taxRateBps: number | null = null;
  /** The idempotency key of every `taxcalc-` calculation asked for. Stripe refuses one key with different parameters, so the fake does too. */
  taxCalcKeys = new Map<string, string>();
  failCalculateTax = false;
  taxSales = new Map<string, string>();
  /** Makes `recordTax` fail, as when Stripe is unreachable. */
  failRecordTax = false;
  /** What each calculation quoted, so the sale recorded from it holds the same figures. */
  private quoted = new Map<string, { gross: number; tax: number }>();
  async recordTax(calculation: string, reference: string) {
    if (this.failRecordTax) throw new Error("stripe is down");
    this.taxSales.set(reference, calculation);
    return { id: `tax_sale_${reference}` };
  }
  /** Makes `retrieveTaxTransaction` fail, as when Stripe is unreachable. */
  failRetrieveTax = false;
  /** What a test says Stripe Tax holds for an id, in place of what the fake worked out: a record, or null for "no such transaction". */
  taxTransactionOverrides = new Map<string, TaxTransactionRecord | null>();
  /**
   * What Stripe Tax holds, worked out from what the fake was asked: a sale (`recordTax`) holds what its calculation quoted, a reversal the amount it was
   * asked for with its share of the sale's tax, and a correction (`restoreTax`) is a new sale for the amount.
   */
  async retrieveTaxTransaction(id: string): Promise<TaxTransactionRecord | null> {
    if (this.failRetrieveTax) throw new Error("stripe is down");
    if (this.taxTransactionOverrides.has(id)) return this.taxTransactionOverrides.get(id) ?? null;
    const sale = [...this.taxSales].find(([reference]) => `tax_sale_${reference}` === id);
    if (sale) { const q = this.quoted.get(sale[1]) ?? { gross: 0, tax: 0 }; return { id, type: "transaction", originalTransaction: null, currency: "cad", grossMinor: BigInt(q.gross), taxMinor: BigInt(q.tax) }; }
    const reversal = this.taxReversals.find((r) => r.id === id);
    if (reversal) {
      const original = await this.retrieveTaxTransaction(`${reversal.transaction}`);
      const share = original && original.grossMinor > 0n ? Math.round(reversal.amountMinor * Number(original.taxMinor) / Number(original.grossMinor)) : 0;
      return { id, type: "reversal", originalTransaction: reversal.transaction, currency: "cad", grossMinor: BigInt(-reversal.amountMinor), taxMinor: BigInt(-share) };
    }
    const correction = this.taxCorrections.find((r) => r.id === id);
    if (correction) return { id, type: "transaction", originalTransaction: null, currency: "cad", grossMinor: BigInt(correction.amountMinor), taxMinor: 0n };
    return null;
  }
  /** Every tax reversal asked for. A reference seen before returns the first, as Stripe's idempotency key does. */
  taxReversals: { lines?: import("./stripe.ts").TaxReversalLine[]; transaction: string; amountMinor: number; reference: string; key: string; id: string }[] = [];
  failReverseTax = false;
  /** Makes Stripe refuse every new tax reversal outright (a 400), as it refuses one that takes more than a line holds. */
  rejectReverseTax = false;
  /** How many times a tax reversal was asked for, answered or not. */
  reverseTaxCalls = 0;
  async reverseTax(transaction: string, amountMinor: number, reference: string, key: string, _options?: import("./stripe.ts").CallOptions, lines?: import("./stripe.ts").TaxReversalLine[]) {
    this.reverseTaxCalls++;
    if (this.failReverseTax) throw new Error("stripe is down");
    const refused = (message: string) => Object.assign(new Error(message), { type: "StripeInvalidRequestError", statusCode: 400, code: "parameter_invalid_integer" });
    let r = this.taxReversals.find((x) => x.key === key);
    if (!r && this.rejectReverseTax) throw refused(`The reversal of ${transaction} cannot be made`);
    if (!r) {
      // A sale recorded from a calculation this fake made knows its lines: as Stripe, a line reversal of more than the line has left is refused.
      const sold = transaction.startsWith("tax_sale_") ? this.calculationLines.get(this.taxSales.get(transaction.slice("tax_sale_".length)) ?? "") : undefined;
      if (sold && lines) for (const line of lines) {
        const original = sold.get(line.reference);
        if (!original) throw new TaxReconciliationError(`Tax transaction ${transaction} has no line for ${line.reference}`);
        const before = this.taxReversals.filter((x) => x.transaction === transaction).flatMap((x) => x.lines ?? []).filter((l) => l.reference === line.reference);
        const amount = before.reduce((sum, l) => sum + l.amountMinor, 0) + line.amountMinor;
        const tax = before.reduce((sum, l) => sum + l.taxMinor, 0) + line.taxMinor;
        if (amount > original.amount || tax > original.tax) throw refused(`Reversing more than line ${line.reference} of ${transaction} holds (${amount} of ${original.amount}, ${tax} tax of ${original.tax})`);
      }
      this.taxReversals.push((r = { transaction, amountMinor, reference, key, ...(lines ? { lines } : {}), id: `taxrev_${this.taxReversals.length + 1}` }));
    }
    if (r.lines) {
      let taxMinor = 0;
      for (const l of r.lines) taxMinor += l.taxMinor;
      return {
        id: r.id,
        lines: r.lines.map((l) => ({ ...l })),
        taxMinor,
        providerBreakdownVerified: true,
      };
    }
    return { id: r.id };
  }
  /** Every tax correction asked for (a returned refund's reversal put back). A key seen before returns the first. */
  taxCorrections: { transaction: string; amountMinor: number; reference: string; key: string; id: string }[] = [];
  failCorrectTax = false;
  async restoreTax(transaction: string, amountMinor: number, reference: string, key: string) {
    if (this.failCorrectTax) throw new Error("stripe is down");
    let r = this.taxCorrections.find((x) => x.key === key);
    if (!r) this.taxCorrections.push((r = { transaction, amountMinor, reference, key, id: `taxfix_${this.taxCorrections.length + 1}` }));
    return { id: r.id };
  }
  readonly historicalTaxes = new Map<string, HistoricalTaxLine[]>();
  async historicalTaxLines(source: HistoricalTaxSource) {
    return this.historicalTaxes.get(source.id) ?? [];
  }
  /** The sale or reversal as per-line figures, for the live check script. `retrieveTaxTransaction` above holds the totals the reconcile reads. */
  async retrieveTaxTransactionLines(id: string): Promise<TaxTransactionView> {
    const lastCalc = this.taxCalls.at(-1);
    const linesTotal = lastCalc?.line_items?.reduce((sum, l) => sum + l.amount, 0) ?? 0;
    const shippingTotal = lastCalc?.shipping_cost?.amount ?? 0;
    const total = linesTotal + shippingTotal + this.taxAmount;
    for (const [ref] of this.taxSales) {
      if (`tax_sale_${ref}` === id) {
        const lineItems = lastCalc?.line_items?.length
          ? lastCalc.line_items.map((l, i) => ({ amount: l.amount, amountTax: i === 0 ? this.taxAmount : 0, reference: l.reference ?? ref }))
          : [{ amount: linesTotal, amountTax: this.taxAmount, reference: ref }];
        return { id, type: "transaction", originalTransaction: null, lineItems, shippingAmountTax: 0 };
      }
    }
    const r = this.taxReversals.find((x) => x.id === id);
    if (r) {
      const amountTax = this.taxAmount > 0
        ? -Math.min(this.taxAmount, Math.max(1, Math.round((r.amountMinor * this.taxAmount) / Math.max(1, total))))
        : 0;
      return {
        id: r.id,
        type: "reversal",
        originalTransaction: r.transaction,
        lineItems: [{ amount: -r.amountMinor, amountTax, reference: r.reference }],
        shippingAmountTax: 0,
      };
    }
    throw Object.assign(new Error(`No such tax transaction: '${id}'`), { code: "resource_missing" });
  }
  async calculateTax(params: Stripe.Tax.CalculationCreateParams, key?: string) {
    if (this.failCalculateTax) throw new Error("stripe tax is down");
    // Only this module's keys (`taxcalc-…`) are held to Stripe's rule; the checkout's own key predates it and its tests reuse one.
    if (key?.startsWith("taxcalc-")) {
      const seen = this.taxCalcKeys.get(key);
      const now = JSON.stringify(params);
      if (seen !== undefined && seen !== now) throw Object.assign(new Error(`Keys for idempotent requests can only be used with the same parameters they were first used with (${key})`), { type: "StripeIdempotencyError" });
      this.taxCalcKeys.set(key, now);
    }
    this.taxCalls.push(params);
    // Like Stripe: an exclusive amount has the tax added on top, an inclusive one holds it (amount_total is then the amounts sent, and the tax is
    // tax_amount_inclusive). The fake takes one behaviour per calculation, which is what Archway sends.
    const behaviours = new Set([...params.line_items!, ...(params.shipping_cost ? [params.shipping_cost] : [])].map((l) => l.tax_behavior ?? "exclusive"));
    if (behaviours.size > 1) throw new Error("FakeStripe models one tax_behavior per calculation");
    const inclusive = behaviours.has("inclusive");
    const isExemptLine = (l: { tax_code?: string }) => l.tax_code === "txcd_00000000";
    const net = params.line_items!.reduce((sum, l) => sum + (isExemptLine(l) ? 0 : l.amount), 0) + (params.shipping_cost?.amount ?? 0);
    const totalAmount = params.line_items!.reduce((sum, l) => sum + l.amount, 0) + (params.shipping_cost?.amount ?? 0);
    const tax = this.taxRateBps === null
      ? (net === 0 && params.line_items!.some(isExemptLine) ? 0 : this.taxAmount)
      : Math.round(net * this.taxRateBps / (inclusive ? 10_000 + this.taxRateBps : 10_000));
    let subtotal = 0;
    const lineTaxes = Object.fromEntries(params.line_items!.map(line => {
      if (isExemptLine(line)) return [line.reference, 0];
      const start = subtotal;
      subtotal += line.amount;
      const share = net ? Math.round(tax * subtotal / net) - Math.round(tax * start / net) : 0;
      return [line.reference, share];
    }));
    const id = key?.startsWith("taxcalc-") ? `taxcalc_${key}` : "taxcalc_test";
    const gross = inclusive ? totalAmount : totalAmount + tax;
    this.quoted.set(id, { gross, tax });
    if (id !== "taxcalc_test") this.calculationLines.set(id, new Map(params.line_items!.map((line) => [line.reference!, { amount: line.amount, tax: lineTaxes[line.reference!] }])));
    return { lineTaxes, id, amount_total: gross, ...(inclusive ? { tax_amount_inclusive: tax } : {}) };
  }
  coupons: Parameters<StripePort["createCoupon"]>[0][] = [];
  /** The ids `deleteCoupon` was asked to delete; `failDeleteCoupon` makes it throw. */
  deletedCoupons: string[] = [];
  failDeleteCoupon = false;
  async deleteCoupon(id: string) {
    if (this.failDeleteCoupon) throw new Error("stripe is down");
    if (!this.coupons.some((c, i) => (c.id ?? `coupon_${i + 1}`) === id)) throw Object.assign(new Error(`No such coupon: '${id}'`), { code: "resource_missing" });
    this.deletedCoupons.push(id);
  }
  failCreate = false;
  private n = 0;
  /** The coupons made, by idempotency key: a key seen before returns the first coupon and makes no second one, as Stripe does; with other parameters it is an error. */
  private couponKeys = new Map<string, { id: string; canon: string }>();
  async createCoupon(params: Parameters<StripePort["createCoupon"]>[0], key?: string) {
    const prior = key ? this.couponKeys.get(key) : undefined;
    if (prior && prior.canon !== canonical(params)) throw idempotencyError(key!);
    if (prior) return { id: prior.id };
    this.coupons.push(params);
    const made = { id: params.id ?? `coupon_${this.coupons.length}` };
    if (key) this.couponKeys.set(key, { ...made, canon: canonical(params) });
    return made;
  }
  /** The products a completed subscription session made at Stripe (its prices' product_data), by id: Archway never made them. */
  sessionProducts = new Map<string, Parameters<StripePort["createProduct"]>[0]>();
  /** The products made, in order, with the idempotency key: a key seen before returns the first product and makes no second one, as Stripe does; with other parameters it is an error. */
  products: { id: string; params: Parameters<StripePort["createProduct"]>[0]; key: string }[] = [];
  async createProduct(params: Parameters<StripePort["createProduct"]>[0], key: string) {
    const prior = this.products.find((p) => p.key === key);
    if (prior && canonical(prior.params) !== canonical(params)) throw idempotencyError(key);
    if (prior) return { id: prior.id };
    const made = { id: `prod_fake_${this.products.length + 1}`, params, key };
    this.products.push(made);
    return { id: made.id };
  }
  /**
   * What the next `createSession` does wrong, once: `timeout_after` makes the session and then fails as a timed-out call does (the caller cannot tell it was
   * made), `timeout_before` fails without making it, `rejected` is Stripe refusing outright (a 400). `null` is normal.
   */
  sessionFault: "timeout_after" | "timeout_before" | "rejected" | null = null;
  /** Every `createSession` call that reached the fake, made or not: the idempotency key it carried. */
  sessionCalls: string[] = [];
  private sessionKeys = new Map<string, { canon: string; created: { id: string; url: string | null; client_secret: string | null } }>();
  async createSession(params: Parameters<StripePort["createSession"]>[0], key: string) {
    if (this.failCreate) throw new Error("stripe is down");
    this.sessionCalls.push(key);
    const fault = this.sessionFault;
    this.sessionFault = null;
    if (fault === "timeout_before") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    if (fault === "rejected") throw Object.assign(new Error("Invalid integer: unit_amount"), { type: "StripeInvalidRequestError", statusCode: 400, code: "parameter_invalid_integer" });
    const refusal = modeRefusal(params);
    if (refusal) throw Object.assign(new Error(refusal), { type: "StripeInvalidRequestError", statusCode: 400, code: "parameter_invalid" });
    // Like Stripe: a key seen before returns the first object when the parameters are the same, and is an error when they are not.
    const canon = JSON.stringify(params);
    const prior = this.sessionKeys.get(key);
    if (prior) {
      if (prior.canon !== canon) throw Object.assign(new Error("Keys for idempotent requests can only be used with the same parameters they were first used with."), { type: "StripeIdempotencyError", statusCode: 400 });
      if (fault === "timeout_after") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
      return prior.created;
    }
    const id = `cs_test_${++this.n}_${randomBytes(6).toString("hex")}`;
    // Like Stripe: an elements session has a client secret and no URL, a hosted one a URL and no client secret.
    const created = params.ui_mode === "elements"
      ? { id, url: null, client_secret: `${id}_secret_${randomBytes(6).toString("hex")}` }
      : { id, url: `https://checkout.stripe.test/c/pay/${id}`, client_secret: null };
    this.sessions.set(id, { params, status: "open", key, client_secret: created.client_secret, created: Math.floor(Date.now() / 1000) });
    this.sessionKeys.set(key, { canon, created });
    if (fault === "timeout_after") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    return created;
  }
  /** Emails set by `updateEmail`, by session id. */
  sessionEmails = new Map<string, string>();
  /**
   * The page's `actions.updateEmail` (Stripe.js, checkout.js commitEmail), with Stripe's rule: a session made with `customer_email` or `customer`
   * refuses it.
   */
  updateEmail(id: string, email: string) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`No such checkout session: ${id}`);
    if (s.params.customer_email || s.params.customer) {
      throw new Error("You cannot update the email because a customer_email or customer with an email is already set on the Checkout Session.");
    }
    this.sessionEmails.set(id, email);
  }
  async expireSession(id: string) {
    const s = this.sessions.get(id);
    if (!s || s.status !== "open") throw new Error("Only Checkout Sessions with a status of `open` can be expired.");
    s.status = "expired";
  }
  /** The line items `listSessionLineItems` returns, by session id, served `lineItemPage` at a time. */
  sessionLineItems = new Map<string, { id: string; metadata: Record<string, string>; amount_tax: number; amount_discount?: number }[]>();
  lineItemPage = 100;
  /** Every page asked for: the session id and the `starting_after` cursor. */
  lineItemCalls: { id: string; startingAfter?: string }[] = [];
  /** Makes the line items read fail, as a timed-out call does. */
  failLineItems = false;
  async *listSessionLineItems(id: string) {
    if (this.failLineItems) throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    const items = this.sessionLineItems.get(id) ?? [];
    for (let i = 0; i < items.length; i += this.lineItemPage) {
      this.lineItemCalls.push({ id, startingAfter: i ? items[i - 1].id : undefined });
      yield* items.slice(i, i + this.lineItemPage);
    }
  }
  async retrieveSession(id: string) {
    if (this.failRetrieve) throw new Error("stripe is down");
    // A session a test lists as Stripe's own (the reconcile's reads) is what Stripe answers for it.
    const listed = (this.listedSessions as { id: string }[]).find((x) => x.id === id);
    if (listed) return listed as unknown as CheckoutSession;
    const s = this.sessions.get(id);
    if (!s) throw Object.assign(new Error("No such session"), { code: "resource_missing" });
    const metadata = Object.fromEntries(Object.entries(s.params.metadata ?? {}).map(([key, value]) => [key, String(value)]));
    return { id, status: s.status, metadata, payment_status: s.paymentStatus ?? (s.status === "complete" ? "paid" as const : "unpaid" as const) };
  }
  /** The shopper finished the payment step: the session is complete, paid unless told otherwise (`unpaid` is a delayed payment method). */
  complete(id: string, paymentStatus: CheckoutSession["payment_status"] = "paid") {
    const s = this.sessions.get(id)!;
    s.status = "complete";
    s.paymentStatus = paymentStatus;
  }
  /** Each invoice's whole list of lines, as GET /v1/invoices/:id/lines lists them; `failInvoiceLines` makes the list call fail. */
  invoiceLines = new Map<string, unknown[]>();
  failInvoiceLines = false;
  invoiceLineCalls: string[] = [];
  async *listInvoiceLineItems(id: string) {
    this.invoiceLineCalls.push(id);
    if (this.failInvoiceLines) throw Object.assign(new Error("stripe is down"), { type: "StripeConnectionError" });
    yield* (this.invoiceLines.get(id) ?? []) as never[];
  }
  /** The payments of each invoice, as GET /v1/invoice_payments lists them. `paidInvoice` adds one; `failInvoicePayments` makes the list call fail. */
  invoicePayments = new Map<string, Stripe.InvoicePayment[]>();
  failInvoicePayments = false;
  /** Every invoice whose payments were asked for. */
  invoicePaymentCalls: string[] = [];
  /** An invoice paid by one payment intent, in the shape GET /v1/invoice_payments returns on API version 2026-11-18.endive. `charge` is the intent's latest charge. */
  paidInvoice(invoice: string, paymentIntent: string, amount: number, charge?: string) {
    if (charge) this.latestCharges.set(paymentIntent, charge);
    this.invoicePayment(invoice, { payment: { type: "payment_intent", payment_intent: paymentIntent }, amount });
  }
  /** One paid payment of an invoice, of any type, amount and currency (default CAD). */
  invoicePayment(invoice: string, o: { payment: Stripe.InvoicePayment.Payment; amount: number; currency?: string; status?: "paid" | "open" }) {
    const list = this.invoicePayments.get(invoice) ?? [];
    list.push({
      id: `inpay_test_${invoice}_${list.length + 1}`, object: "invoice_payment", amount_paid: o.amount, amount_requested: o.amount, created: STRIPE_CREATED, currency: o.currency ?? "cad",
      invoice, is_default: list.length === 0, livemode: false, payment: o.payment, status: o.status ?? "paid",
      status_transitions: { canceled_at: null, paid_at: o.status === "open" ? null : STRIPE_CREATED },
    });
    this.invoicePayments.set(invoice, list);
  }
  async *listInvoicePayments(params: Stripe.InvoicePaymentListParams) {
    this.invoicePaymentCalls.push(params.invoice ?? "");
    if (this.failInvoicePayments) throw Object.assign(new Error("stripe is down"), { type: "StripeConnectionError" });
    yield* (this.invoicePayments.get(params.invoice ?? "") ?? []).filter((p) => !params.status || p.status === params.status);
  }
  /** The invoices GET /v1/invoices/:id answers with, by id; any other id is "No such invoice", as at Stripe. */
  invoiceObjects = new Map<string, Record<string, unknown>>();
  async retrieveInvoice(id: string) {
    const invoice = this.invoiceObjects.get(id);
    if (!invoice) throw Object.assign(new Error("No such invoice"), { code: "resource_missing" });
    return invoice as never;
  }
  /**
   * Every POST /v1/invoices/:id/pay that reached the fake, with its key, before the key is looked at. A key seen before answers as it did, as at Stripe.
   * `payDecline` makes the next new pay decline as a StripeCardError (402) with that code and decline code. A paid invoice is refused as at Stripe.
   */
  payCalls: { id: string; key: string }[] = [];
  payDecline: { code: string; decline_code: string; message: string } | null = null;
  private payAnswers = new Map<string, { id: string; status: string } | Error>();
  async payInvoice(id: string, key: string) {
    this.payCalls.push({ id, key });
    let answer = this.payAnswers.get(key);
    if (!answer) {
      const invoice = this.invoiceObjects.get(id);
      if (!invoice) answer = Object.assign(new Error("No such invoice"), { type: "StripeInvalidRequestError", statusCode: 404, code: "resource_missing" });
      else if (invoice.status === "paid") answer = Object.assign(new Error("Invoice is already paid"), { type: "StripeInvalidRequestError", statusCode: 400, code: "invoice_already_paid" });
      else if (this.payDecline) answer = Object.assign(new Error(this.payDecline.message), { type: "StripeCardError", statusCode: 402, ...this.payDecline });
      else answer = { id, status: "paid" };
      this.payDecline = null;
      this.payAnswers.set(key, answer);
    }
    if (answer instanceof Error) throw answer;
    return answer;
  }
  async *listRefunds(params: { charge?: string; payment_intent?: string; starting_after?: string; limit?: number; created?: unknown }) {
    this.refundListCalls.push(params.charge ?? params.payment_intent ?? "");
    if (this.failListRefunds) throw new Error("stripe is down");
    if (!params.charge && !params.payment_intent) {
      // Every refund of the account, newest first as Stripe lists them (a test lists them oldest first in `refundsByCharge`): each names its charge and payment intent.
      const all = [...this.refundsByCharge].flatMap(([charge, list]) => list.map((r) => ({ object: "refund", currency: "cad", charge, payment_intent: this.intentOfCharge(charge), ...r })));
      yield* this.paged(inRange(all, params.created).toReversed(), params) as unknown as Stripe.Refund[];
      return;
    }
    for (const r of this.refundsByCharge.get(params.charge ?? "") ?? []) yield { object: "refund", currency: "cad", ...r } as unknown as Stripe.Refund;
    // The refunds `createRefund` made, as Stripe lists them for a payment intent: with the metadata they were made with.
    if (params.payment_intent) for (const c of this.refundCalls) if (c.params.payment_intent === params.payment_intent) {
      yield { object: "refund", id: c.id, amount: Number(c.params.amount), status: "succeeded", currency: "cad", metadata: c.params.metadata ?? {}, payment_intent: params.payment_intent } as unknown as Stripe.Refund;
    }
  }
  private intentOfCharge(charge: string): string | null {
    const found = (this.listedCharges as { id: string; payment_intent?: string | { id: string } | null }[]).find((c) => c.id === charge);
    return !found?.payment_intent ? null : typeof found.payment_intent === "string" ? found.payment_intent : found.payment_intent.id;
  }
  /** Stripe's paging as the SDK's auto-paging iterator shows it: the list after `starting_after` (the id of the last object already read), in one stream. */
  private paged<T extends { id: string }>(list: T[], params?: { starting_after?: string }): T[] {
    return list.slice(params?.starting_after ? list.findIndex((x) => x.id === params.starting_after) + 1 : 0);
  }
  /**
   * What the next `createRefund` does wrong, once: `timeout_after` makes the refund and then fails as a timed-out call does (the caller cannot tell it was made),
   * `timeout_before` fails without making it, `rejected` is Stripe refusing outright (a 400). `null` is normal.
   */
  refundFault: "timeout_after" | "timeout_before" | "rejected" | null = null;
  /** The status the refund is made with. */
  refundStatus = "succeeded";
  async createRefund(params: Parameters<StripePort["createRefund"]>[0], key: string) {
    if (this.failCreateRefund) throw new Error("stripe is down");
    const fault = this.refundFault;
    this.refundFault = null;
    if (fault === "timeout_before") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    if (fault === "rejected") throw Object.assign(new Error("Refund amount is greater than the unrefunded amount on the charge"), { type: "StripeInvalidRequestError", statusCode: 400, code: "amount_too_large" });
    let call = this.refundCalls.find((c) => c.key === key);
    if (!call) this.refundCalls.push((call = { params, key, id: `re_test_${this.refundCalls.length + 1}` }));
    if (fault === "timeout_after") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    return { id: call.id, status: this.refundStatus, amount: Number(call.params.amount) };
  }
  /**
   * Every subscription change `cancelSubscription` and `updateSubscription` were asked for, with the idempotency key. An update's key seen before is not
   * recorded again, as at Stripe. A cancel is a DELETE, whose key Stripe ignores: each one that reaches a subscription held here is recorded.
   */
  subscriptionCalls: { id: string; kind: "cancel" | "update"; params?: Parameters<StripePort["updateSubscription"]>[1]; key: string }[] = [];
  failSubscriptionCalls = false;
  /**
   * What the next `cancelSubscription` or `updateSubscription` does wrong, once: `timeout_after` makes the change and then fails as a timed-out call does
   * (the caller cannot tell it was made), `timeout_before` fails without making it. `null` is normal.
   */
  subscriptionFault: "timeout_after" | "timeout_before" | null = null;
  /** Makes `retrieveSubscription` fail, as when Stripe is unreachable. */
  failRetrieveSubscription = false;
  private takeSubscriptionFault() {
    const fault = this.subscriptionFault;
    this.subscriptionFault = null;
    if (fault === "timeout_before") throw timedOut();
    return fault;
  }
  /** The subscriptions GET /v1/subscriptions/:id answers with, by id; any other id is "No such subscription", as at Stripe. */
  subscriptionObjects = new Map<string, Record<string, unknown>>();
  /** Stripe's time now, in seconds, when a test sets it: the Date header of the answer to a subscription GET (stripe-node's `lastResponse`). */
  clock: number | null = null;
  private now() { return this.clock ?? Math.floor(Date.now() / 1000); }
  /** As Stripe answers: the subscription with its first 10 items embedded, and `items.has_more` when it holds more. */
  async retrieveSubscription(id: string) {
    if (this.failRetrieveSubscription) throw timedOut();
    const held = this.subscriptionObjects.get(id) as FakeSubscription | undefined;
    if (!held) throw noSuchSubscription(id);
    const sub = held.items ? { ...held, items: { ...held.items, data: held.items.data.slice(0, EMBEDDED_ITEMS), has_more: held.items.has_more || held.items.data.length > EMBEDDED_ITEMS } } : held;
    if (this.clock === null) return sub as never;
    return Object.defineProperty({ ...sub }, "lastResponse", { enumerable: false, value: { headers: { date: new Date(this.clock * 1000).toUTCString() } } }) as never;
  }
  /** Runs while a subscription cancel is in flight, as a second admin acting at the same moment would. */
  duringSubscriptionCancel: (() => Promise<void>) | null = null;
  /**
   * Ends the subscription: it is `canceled` when read again. One held here that has ended already is "No such subscription" to a second cancel, whatever
   * its key, as at Stripe. Of one no test holds (no state to read), a cancel with a key seen before is taken for the same one.
   *
   * As stripe-node does with `maxNetworkRetries` above 0 (`options.retries`), a try that timed out is sent again: a DELETE's key is ignored, so
   * the retry of a cancel that landed is "No such subscription", and that is the answer the caller gets.
   */
  async cancelSubscription(id: string, key: string, options?: CallOptions): Promise<{ id: string; status: string }> {
    if (this.failSubscriptionCalls) throw new Error("stripe is down");
    const fault = this.subscriptionFault;
    this.subscriptionFault = null;
    if (fault === "timeout_before") {
      if (options?.retries) return this.cancelSubscription(id, key, { ...options, retries: 0 });
      throw timedOut();
    }
    const held = this.subscriptionObjects.get(id) as FakeSubscription | undefined;
    if (held?.status === "canceled") throw noSuchSubscription(id);
    if (held) Object.assign(held, { status: "canceled", canceled_at: this.now() });
    if (held || !this.subscriptionCalls.some((c) => c.key === key)) this.subscriptionCalls.push({ id, kind: "cancel", params: undefined, key });
    if (fault === "timeout_after") {
      if (options?.retries) return this.cancelSubscription(id, key, { ...options, retries: 0 });
      throw timedOut();
    }
    await this.duringSubscriptionCancel?.();
    return { id, status: "canceled" };
  }
  /**
   * Stripe customers' addresses by customer id (`shipping.address` and `address`) and cards' billing addresses by payment method id: where Stripe Tax
   * places a subscription (docs.stripe.com/tax/customer-locations). None is set unless a test sets it. Nothing here writes them: only tests do.
   */
  customerAddresses = new Map<string, { shipping?: FakeStripeAddress; address?: FakeStripeAddress }>();
  paymentMethodAddresses = new Map<string, FakeStripeAddress>();
  customerTaxAddressCalls: { customerId: string; paymentMethodId: string | null }[] = [];
  /** As the real client reads it: the customer's shipping address, else their address, else the card's billing address, else null. */
  async customerTaxAddress(customerId: string, paymentMethodId: string | null): Promise<StripeTaxAddress | null> {
    this.customerTaxAddressCalls.push({ customerId, paymentMethodId });
    const c = this.customerAddresses.get(customerId);
    if (c?.shipping) return { source: "shipping", address: c.shipping };
    if (c?.address) return { source: "address", address: c.address };
    const card = paymentMethodId && this.paymentMethodAddresses.get(paymentMethodId);
    return card ? { source: "payment_method", address: card } : null;
  }
  /** Every subscription `createSubscription` made, in order, with the idempotency key: a key seen before returns the first and makes no second one, as at Stripe. */
  createdSubscriptions: { id: string; params: Parameters<StripePort["createSubscription"]>[0]; key: string }[] = [];
  /** Stripe's refusal of the next createSubscription calls (an invalid request, HTTP 400, with this code), as for a customer Stripe Tax cannot place. */
  refuseSubscriptionCreate: { code: string; message: string } | null = null;
  async createSubscription(params: Parameters<StripePort["createSubscription"]>[0], key: string) {
    if (this.failSubscriptionCalls) throw new Error("stripe is down");
    if (this.refuseSubscriptionCreate) {
      throw Object.assign(new Error(this.refuseSubscriptionCreate.message), { type: "StripeInvalidRequestError", statusCode: 400, code: this.refuseSubscriptionCreate.code });
    }
    const prior = this.createdSubscriptions.find((s) => s.key === key);
    if (prior && canonical(prior.params) !== canonical(params)) throw idempotencyError(key);
    if (prior) return { id: prior.id, status: "trialing" };
    const made = { id: `sub_created_${this.createdSubscriptions.length + 1}`, params, key };
    this.createdSubscriptions.push(made);
    return { id: made.id, status: "trialing" };
  }
  /** Runs before an update reaches the fake, as a slow network or a second admin acting at that moment would: the update lands when it settles. */
  beforeSubscriptionUpdate: ((key: string, params: Parameters<StripePort["updateSubscription"]>[1]) => Promise<void>) | null = null;
  /**
   * A key seen before returns the first answer and changes nothing, as at Stripe; the same key with other parameters (or for another subscription) is
   * Stripe's idempotency error. An update Stripe refuses (applySubscriptionUpdate) changes nothing and saves no answer for its key.
   */
  async updateSubscription(id: string, params: Parameters<StripePort["updateSubscription"]>[1], key: string) {
    await this.beforeSubscriptionUpdate?.(key, params);
    if (this.failSubscriptionCalls) throw new Error("stripe is down");
    const fault = this.takeSubscriptionFault();
    const prior = this.subscriptionCalls.find((c) => c.key === key);
    if (prior) {
      if (prior.kind !== "update" || prior.id !== id || canonical(prior.params) !== canonical(params)) throw idempotencyError(key);
      return { id, status: "active" };
    }
    const sub = this.subscriptionObjects.get(id) as FakeSubscription | undefined;
    if (sub) applySubscriptionUpdate(sub, params, this.subscriptionCalls.length + 1, this.now());
    this.subscriptionCalls.push({ id, kind: "update", params, key });
    if (fault === "timeout_after") throw timedOut();
    return { id, status: String(sub?.status ?? "active") };
  }
  /** GET /v1/subscription_items, every page: each item with its price's product expanded (a product FakeStripe made or a session made; else no metadata). */
  async *listSubscriptionItems(subscriptionId: string) {
    const sub = this.subscriptionObjects.get(subscriptionId) as FakeSubscription | undefined;
    if (!sub) throw noSuchSubscription(subscriptionId);
    for (const item of sub.items?.data ?? []) {
      const id = typeof item.price.product === "string" ? item.price.product : (item.price.product as { id: string }).id;
      const made = (this.products.find((p) => p.id === id)?.params ?? this.sessionProducts.get(id)) as { metadata?: Record<string, string>; name?: string } | undefined;
      yield { ...item, price: { ...item.price, product: { id, object: "product", name: made?.name ?? "", metadata: { ...made?.metadata } } } } as never;
    }
  }
  /**
   * The invoice of the subscription's next cycle, as Stripe bills what it holds: one line per item, each amount_off coupon spread over the items its
   * `applies_to.products` lists (every item when it lists none) in proportion to their amounts, and each line taxed at `taxBps(product)` on what is
   * left (exclusive, added on top). Lines carry Stripe's `discount_amounts` and `taxes`; `total_discount_amounts` and the total follow.
   */
  cycleInvoice(id: string, taxBps: (product: string) => number) {
    const sub = this.subscriptionObjects.get(id) as FakeSubscription | undefined;
    if (!sub?.items) throw new Error(`FakeStripe holds no items for ${id}`);
    const items = sub.items.data.map((i) => ({ id: i.id, product: i.price.product, amount: i.quantity * i.price.unit_amount, quantity: i.quantity, discount: 0 }));
    const coupons = (Array.isArray(sub.discounts) ? sub.discounts : []).map((d) => this.couponById(d.coupon));
    for (const coupon of coupons) {
      const listed = coupon.applies_to?.products;
      const takers = items.filter((i) => !listed || listed.includes(i.product));
      const base = takers.reduce((sum, i) => sum + i.amount, 0);
      const off = Math.min(Number(coupon.amount_off ?? 0), base);
      let running = 0;
      for (const i of takers) {
        const start = running;
        running += i.amount;
        i.discount += base ? Math.round(off * running / base) - Math.round(off * start / base) : 0;
      }
    }
    const lines = items.map((i) => {
      const tax = Math.round((i.amount - i.discount) * taxBps(i.product) / 10_000);
      return { id: `il_${i.id}`, amount: i.amount, quantity: i.quantity, ...(tax ? { taxes: [{ amount: tax, tax_behavior: "exclusive" }] } : {}),
        ...(i.discount ? { discount_amounts: [{ amount: i.discount, discount: "di_fake" }] } : {}), tax };
    });
    const discount = items.reduce((sum, i) => sum + i.discount, 0);
    const tax = lines.reduce((sum, l) => sum + l.tax, 0);
    return { total: items.reduce((sum, i) => sum + i.amount, 0) - discount + tax, tax, discount, lines: lines.map(({ tax: _t, ...l }) => l) };
  }
  private couponById(id: string) {
    const at = this.coupons.findIndex((c, i) => (c.id ?? `coupon_${i + 1}`) === id);
    if (at < 0) throw new Error(`No such coupon: '${id}'`);
    return this.coupons[at];
  }
  /** Saved Stripe customer + payment_method per original payment intent id, for testing off-session exchange charges. */
  savedPaymentMethods = new Map<string, { customer: string; payment_method: string }>();
  exchangePaymentIntentCalls: { params: Parameters<StripePort["createPaymentIntent"]>[0]; key: string; id: string; status: string; expired?: boolean }[] = [];
  /** Live status per payment intent id, as `retrievePaymentIntent` reports it after asynchronous transitions. */
  intentStatuses = new Map<string, string>();
  failPaymentIntent = false;
  paymentIntentStatus = "succeeded";
  /** What the next `createPaymentIntent` does wrong, once: `timeout_after` makes the payment intent and then fails as a timed-out call does, `timeout_before` fails without making it. */
  paymentIntentFault: "timeout_after" | "timeout_before" | null = null;
  /** Runs inside `createPaymentIntent`, after the payment intent exists and before the answer: as a second admin acting at the same moment would. */
  duringPaymentIntent: (() => Promise<void>) | null = null;
  /** The card error the next `createPaymentIntent` calls are refused with, as Stripe refuses a declined off-session card (`card_declined`, `insufficient_funds`). */
  declinePaymentIntent: string | null = null;
  /** Simulates Stripe pruning idempotency keys after 24 hours so subsequent creates with the same key no longer replay. */
  expirePaymentIntentKeys(prefix = "") {
    for (const c of this.exchangePaymentIntentCalls) if (!prefix || c.key.startsWith(prefix)) c.expired = true;
  }
  async createPaymentIntent(params: Parameters<StripePort["createPaymentIntent"]>[0], key: string) {
    const existing = this.exchangePaymentIntentCalls.find((c) => c.key === key && !c.expired);
    if (existing) {
      return { id: existing.id, status: existing.status, amount: Number(existing.params.amount), currency: String(existing.params.currency), client_secret: `${existing.id}_secret_test` };
    }
    if (this.declinePaymentIntent) throw Object.assign(new Error("Your card was declined."), { type: "StripeCardError", statusCode: 402, code: "card_declined", decline_code: this.declinePaymentIntent });
    if (this.failPaymentIntent) throw Object.assign(new Error("Your card requires authentication"), { type: "StripeCardError", statusCode: 402, code: "authentication_required" });
    const fault = this.paymentIntentFault;
    this.paymentIntentFault = null;
    if (fault === "timeout_before") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    const call = { params, key, id: `pi_test_exch_${this.exchangePaymentIntentCalls.length + 1}`, status: this.paymentIntentStatus };
    this.exchangePaymentIntentCalls.push(call);
    if (!this.intentStatuses.has(call.id)) this.intentStatuses.set(call.id, call.status);
    await this.duringPaymentIntent?.();
    if (fault === "timeout_after") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    return { id: call.id, status: call.status, amount: Number(call.params.amount), currency: String(call.params.currency), client_secret: `${call.id}_secret_test` };
  }
  /** The charge each payment intent made (its `latest_charge`); `failRetrievePaymentIntent` makes the retrieve fail. */
  latestCharges = new Map<string, string>();
  /** The metadata each payment intent carries (a Checkout session's `payment_intent_data.metadata`). */
  intentMetadata = new Map<string, Record<string, string>>();
  failRetrievePaymentIntent = false;
  /** The card error each payment intent's last payment failed with (its `last_payment_error`). */
  paymentErrors = new Map<string, PaymentError>();
  /** Every payment intent retrieved. */
  paymentIntentRetrieves: string[] = [];
  async retrievePaymentIntent(id: string) {
    this.paymentIntentRetrieves.push(id);
    if (this.failRetrievePaymentIntent) throw Object.assign(new Error("stripe is down"), { type: "StripeConnectionError" });
    const saved = this.savedPaymentMethods.get(id);
    return { id, status: this.intentStatuses.get(id) ?? "succeeded", customer: saved?.customer ?? null, payment_method: saved?.payment_method ?? null, latest_charge: this.latestCharges.get(id) ?? null,
      metadata: this.intentMetadata.get(id) ?? {}, last_payment_error: this.paymentErrors.get(id) ?? null };
  }
  /** Every direct PaymentIntent confirmation (agent checkout), deduplicated by idempotency key like Stripe. */
  paymentIntentCalls: { params: ConfirmPaymentIntentParams; key: string; result: PaymentIntentResult }[] = [];
  failConfirmPaymentIntent = false;
  /** What the next `confirmPaymentIntent` does wrong, once: `timeout_after` takes the payment and then fails as a timed-out call does, `timeout_before` fails without taking it. */
  confirmFault: "timeout_after" | "timeout_before" | null = null;
  /** Runs once the provider has its answer and before the caller gets it, as another request acting at that moment would. */
  duringConfirm: (() => Promise<void>) | null = null;
  /** Every confirm attempt that reached Stripe's front door, replays included, with its key and the parameters it carried. */
  confirmAttempts: { key: string; params: ConfirmPaymentIntentParams }[] = [];
  canceledIntents: string[] = [];
  failCancelPaymentIntent = false;
  async cancelPaymentIntent(id: string, _key: string) {
    if (this.failCancelPaymentIntent) throw new Error("stripe is down");
    const call = this.paymentIntentCalls.find((c) => c.result.id === id);
    if (call?.result.status === "succeeded") throw new Error("This PaymentIntent has already succeeded and cannot be canceled.");
    this.canceledIntents.push(id);
    return { id, status: "canceled" };
  }
  failFindPaymentIntent = false;
  async findPaymentIntent(attemptId: string) {
    if (this.failFindPaymentIntent) throw new Error("stripe is down");
    const confirmed = this.paymentIntentCalls.find((c) => c.params.metadata.attempt_id === attemptId)?.result;
    if (confirmed) return confirmed;
    // An off-session payment intent (`createPaymentIntent`) is found by the same metadata.
    const made = this.exchangePaymentIntentCalls.find((c) => (c.params.metadata as Record<string, string> | undefined)?.attempt_id === attemptId);
    if (!made) return null;
    const amount = Number(made.params.amount);
    const status = this.canceledIntents.includes(made.id) ? "canceled" : this.paymentIntentStatus;
    return { id: made.id, status, amount, amountReceived: status === "succeeded" ? amount : 0, currency: String(made.params.currency), chargeId: null, clientSecret: null };
  }
  async confirmPaymentIntent(params: ConfirmPaymentIntentParams, key: string): Promise<PaymentIntentResult> {
    if (this.failConfirmPaymentIntent) throw new Error("stripe is down");
    this.confirmAttempts.push({ key, params });
    const prior = this.paymentIntentCalls.find((c) => c.key === key);
    // Like Stripe: a key that comes back with other parameters is an error, not a second charge.
    if (prior && JSON.stringify(prior.params) !== JSON.stringify(params)) throw Object.assign(new Error("Keys for idempotent requests can only be used with the same parameters they were first used with."), { type: "StripeIdempotencyError" });
    const fault = this.confirmFault;
    this.confirmFault = null;
    if (fault === "timeout_before") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    if (prior) {
      if (fault === "timeout_after") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
      return prior.result;
    }
    const token = params.sharedPaymentGrantedToken ?? params.paymentMethod ?? params.cardToken ?? "";
    const declined = token.includes("decline") || token.includes("Declined") || token === "spt_declined" || token === "pm_card_chargeDeclined" || token === "tok_chargeDeclined";
    const requiresAction = token.includes("3ds") || token === "pm_card_authenticationRequired" || token === "spt_requires_action";
    const id = `pi_test_${++this.n}_${randomBytes(4).toString("hex")}`;
    const result: PaymentIntentResult = declined
      ? { id, status: "failed", amount: params.amount, amountReceived: 0, currency: params.currency.toLowerCase(), chargeId: null, clientSecret: null, declineCode: "card_declined", errorMessage: "Your card was declined." }
      : requiresAction
        ? { id, status: "requires_action", amount: params.amount, amountReceived: 0, currency: params.currency.toLowerCase(), chargeId: null, clientSecret: `${id}_secret_test` }
        : { id, status: "succeeded", amount: params.amount, amountReceived: params.amount, currency: params.currency.toLowerCase(), chargeId: `ch_test_${this.n}`, clientSecret: `${id}_secret_test` };
    this.paymentIntentCalls.push({ params, key, result });
    const during = this.duringConfirm;
    this.duringConfirm = null;
    await during?.();
    if (fault === "timeout_after") throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    return result;
  }
  // The reconcile reads these. `listedSessions`, `listedCharges` and `listedDisputes` are what Stripe's list calls return (Stripe objects).
  listedSessions: unknown[] = [];
  listedCharges: unknown[] = [];
  listedDisputes: unknown[] = [];
  /** How many times each list was asked for. */
  listCalls = { sessions: 0, charges: 0, disputes: 0 };
  /** Whether `listSessions` was asked for open sessions: a lookup of the sessions this fake made (the reconcile asks without a status and sees `listedSessions` only). */
  failListSessions = false;
  /** The lookup finds nothing (its answer is empty, not an error), as when a session is not yet listed: a retry then relies on Stripe's key alone. */
  blindListSessions = false;
  /** The parameters of every `listSessions` call, in order. */
  listSessionParams: unknown[] = [];
  /** Sessions the open-session lookup walked past, over all calls: what a lookup costs in Stripe reads. */
  sessionsRead = 0;
  async *listSessions(params?: { status?: string; created?: { gte?: number; lte?: number } | number; starting_after?: string; limit?: number }) {
    this.listCalls.sessions++;
    this.listSessionParams.push(params);
    if (this.failListSessions) throw new Error("stripe is down");
    if (params?.status === "open") {
      if (this.blindListSessions) return;
      // Like Stripe: `created` is a range on when the session was made, and the newest come first.
      const range = typeof params.created === "object" ? params.created : undefined;
      for (const [id, s] of [...this.sessions].reverse().sort((a, b) => b[1].created - a[1].created)) {
        if (s.status !== "open" || (range?.gte !== undefined && s.created < range.gte) || (range?.lte !== undefined && s.created > range.lte)) continue;
        this.sessionsRead++;
        yield { id, object: "checkout.session", status: "open", created: s.created, metadata: s.params.metadata ?? {}, url: `https://checkout.stripe.test/c/pay/${id}` } as unknown as CheckoutSession;
      }
      return;
    }
    yield* this.paged(this.listedSessions as CheckoutSession[], params);
  }
  /** A charge list narrowed by payment intent when asked, as Stripe does. */
  async *listCharges(params?: { payment_intent?: string; starting_after?: string; limit?: number }) {
    this.listCalls.charges++;
    const all = this.listedCharges as (Stripe.Charge & { payment_intent?: string | { id: string } | null })[];
    const own = params?.payment_intent ? all.filter((c) => (typeof c.payment_intent === "string" ? c.payment_intent : c.payment_intent?.id) === params.payment_intent) : all;
    yield* this.paged(own, params);
  }
  async *listDisputes(params?: { payment_intent?: string; starting_after?: string; limit?: number; created?: unknown }) {
    this.listCalls.disputes++;
    const all = this.listedDisputes as (Stripe.Dispute & { payment_intent?: string | { id: string } | null })[];
    const own = params?.payment_intent ? all.filter((d) => (typeof d.payment_intent === "string" ? d.payment_intent : d.payment_intent?.id) === params.payment_intent) : all;
    yield* this.paged(inRange(own, params?.created), params);
  }
  /** The session the last createSession call made. */
  last() {
    const [id, s] = [...this.sessions].at(-1)!;
    return { id, ...s };
  }
}

export const fakeDeps = (stripe: StripePort, overrides: Partial<CheckoutDeps> = {}): CheckoutDeps => {
  const deps = {
    stripe, webhookSecret: () => WEBHOOK_SECRET, publicUrl: "http://archway.test", storefrontUrl: "http://store.test", tag: { env: "test", host: "archway.test" },
    checkoutUi: "elements" as const, stripePublishableKey: "pk_test_fake_publishable_key", acpTestVault: true, ...overrides,
  };
  return { ...deps, checkoutOrigin: overrides.checkoutOrigin ?? checkoutOrigin(deps) };
};

export const testApp = (db: Db, deps: CheckoutDeps, email?: EmailDeps) => {
  const app = new Hono();
  app.onError((err, c) => { console.error(err); return c.text("Internal error", 500); });
  app.route("/", checkoutRoutes(db, deps, email));
  app.route("/", webhookRoutes(db, deps));
  return app;
};

/**
 * Stripe's `created` (seconds) for the events and objects the tests make. It was 1_800_000_000 (2027-01-15T08:00Z), weeks after the tests were
 * written, so every Stripe record was later than anything a test wrote to the database and a renewal's order was new. It moves with the run to
 * keep that true: 08:00 UTC nine days after the 6th of the first month whose 6th is at least four weeks after the run starts. That 6th is cycle 1's
 * date in src/subscriptions/test-support.ts (NEXT_PERIOD_END), as 2027-01-06 was.
 */
export const STRIPE_CREATED = (() => {
  const soon = new Date(Date.now() + 28 * 86_400_000);
  const sixth = Date.UTC(soon.getUTCFullYear(), soon.getUTCMonth(), 6);
  const cycle1 = sixth >= soon.getTime() ? sixth : Date.UTC(soon.getUTCFullYear(), soon.getUTCMonth() + 1, 6);
  return cycle1 / 1000 + 9 * 86_400 + 8 * 3600;
})();

let eventCounter = 0;
export const stripeEvent = (type: string, object: unknown, id = `evt_test_${++eventCounter}`): StripeEvent =>
  ({ id, object: "event", type, created: STRIPE_CREATED + eventCounter, livemode: false, data: { object } }) as unknown as StripeEvent;

export type SessionOptions = {
  checkoutId: string; orgId: string; sessionId: string; amountTotal: number; paymentStatus?: CheckoutSession["payment_status"];
  email?: string; paymentIntent?: string | null; currency?: string;
  /** The shipping the shopper picked inside Stripe's page: its cost before tax, the rates the session offered, and which of them was picked. */
  shipping?: { amount: number; tax?: number; offered?: number[]; pickedIndex?: number };
  /** Stripe Tax's answer: the tax of the whole session, and the status of the calculation. */
  tax?: { amount: number; status?: string };
  /** The country (and state) of the shipping address the shopper typed. */
  address?: { country: string; state?: string; postalCode?: string };
};
/** What Stripe puts in `data.object` of a checkout.session event. Only the fields the order code reads. */
export const sessionObject = (o: SessionOptions) => ({
  ...(o.shipping ? {
    shipping_options: (o.shipping.offered ?? [o.shipping.amount]).map((amount, i) => ({ shipping_amount: amount, shipping_rate: `shr_test_${i}` })),
    shipping_cost: { amount_subtotal: o.shipping.amount, amount_tax: o.shipping.tax ?? 0, amount_total: o.shipping.amount + (o.shipping.tax ?? 0), shipping_rate: `shr_test_${o.shipping.pickedIndex ?? 0}` },
  } : {}),
  ...(o.tax ? { total_details: { amount_tax: o.tax.amount, amount_shipping: o.shipping?.amount ?? 0 }, automatic_tax: { enabled: true, status: o.tax.status ?? "complete" } } : {}),
  id: o.sessionId, object: "checkout.session", client_reference_id: o.checkoutId, metadata: { org_id: o.orgId, checkout_id: o.checkoutId },
  payment_status: o.paymentStatus ?? "paid", status: "complete", amount_total: o.amountTotal, currency: o.currency ?? "cad",
  payment_intent: o.paymentIntent === undefined ? "pi_test_1" : o.paymentIntent,
  customer_details: { email: o.email ?? "Shopper@Example.com", name: "Ada Lovelace", phone: "+14165550100", address: { line1: "1 Main St", city: "Toronto", country: "CA", postal_code: "M5V 1A1" } },
  collected_information: { shipping_details: { name: "Ada Lovelace", address: { line1: "1 Main St", city: "Toronto", state: o.address?.state ?? "ON", country: o.address?.country ?? "CA", postal_code: o.address?.postalCode ?? "M5V 1A1" } } },
});

/** Typed SessionLike fixture matching Stripe's checkout.session shape for direct ensureOrder calls. */
export const sessionLike = (o: SessionOptions): SessionLike => ({
  id: o.sessionId,
  client_reference_id: o.checkoutId,
  metadata: { org_id: o.orgId, checkout_id: o.checkoutId },
  payment_status: o.paymentStatus ?? "paid",
  amount_total: o.amountTotal,
  currency: o.currency ?? "cad",
  payment_intent: o.paymentIntent === undefined ? "pi_test_1" : o.paymentIntent,
  customer_email: null,
  customer_details: {
    business_name: null,
    email: o.email ?? "Shopper@Example.com",
    individual_name: null,
    name: "Ada Lovelace",
    phone: "+14165550100",
    tax_exempt: "none",
    tax_ids: [],
    address: { line1: "1 Main St", line2: null, city: "Toronto", state: o.address?.state ?? "ON", country: o.address?.country ?? "CA", postal_code: o.address?.postalCode ?? "M5V 1A1" },
  },
  collected_information: {
    shipping_details: {
      name: "Ada Lovelace",
      address: { line1: "1 Main St", city: "Toronto", state: o.address?.state ?? "ON", country: o.address?.country ?? "CA", postal_code: o.address?.postalCode ?? "M5V 1A1" },
    },
  },
  ...(o.shipping ? {
    shipping_options: (o.shipping.offered ?? [o.shipping.amount]).map((amount, i) => ({ shipping_amount: amount, shipping_rate: `shr_test_${i}` })),
    shipping_cost: { amount_subtotal: o.shipping.amount, amount_tax: o.shipping.tax ?? 0, amount_total: o.shipping.amount + (o.shipping.tax ?? 0), shipping_rate: `shr_test_${o.shipping.pickedIndex ?? 0}` },
  } : {}),
  ...(o.tax ? { total_details: { amount_tax: o.tax.amount, amount_shipping: o.shipping?.amount ?? 0 }, automatic_tax: { enabled: true, status: o.tax.status ?? "complete" } } : {}),
});

/** Creates a customer via admin API and mints a verified Customer Account API access token for store-credit tests. */
export async function signedInCustomer(
  w: { db: Db; shop: { orgId: string }; ok: (method: string, path: string, body: unknown, status?: number) => Promise<Record<string, unknown>> },
  email: string,
  clientPrefix = "test-sc",
) {
  const created = await w.ok("POST", "/customers", { email, firstName: "Ada", lastName: "Lovelace" }, 201);
  const customerId = created.id as string;
  const clientId = `${clientPrefix}-${randomUUID()}`;
  await w.db.insert(customerAccountClients).values({
    orgId: w.shop.orgId,
    id: randomUUIDv7(),
    clientId,
    redirectUris: ["https://store.example.test/callback"],
  });
  const tokens = await withTx(w.db, (tx) => issueTokens(tx, w.shop.orgId, customerId, clientId, new Date(), "openid email customer-account-api:full", randomUUID()));
  return { customerId, accessToken: tokens.accessToken };
}
/** A charge as `charge.refunded` carries it. `refunds` adds the charge's refund list, which Stripe includes only when it is expanded. */
export const chargeObject = (o: { id?: string; paymentIntent: string; amountRefunded: number; orgId: string; currency?: string; refunds?: RefundLike[] }) => ({
  id: o.id ?? "ch_test_1", object: "charge", amount_refunded: o.amountRefunded, currency: o.currency ?? "cad", payment_intent: o.paymentIntent,
  metadata: { org_id: o.orgId }, ...(o.refunds ? { refunds: { object: "list", data: o.refunds } } : {}),
});

/** POSTs an event to the webhook route, signed the way Stripe signs it. */
export async function deliver(app: Hono, orgId: string, event: StripeEvent, secret = WEBHOOK_SECRET) {
  const body = JSON.stringify(event);
  return withOrg(orgId, () => app.request(`/webhooks/stripe/${orgId}`, { method: "POST", body, headers: { "stripe-signature": signPayload(body, secret), "content-type": "application/json" } }));
}

/** Starts a checkout through the real route and returns the open checkout row with its fake Stripe session. */
export async function beginCheckout(app: Hono, shop: Shop, stripe: FakeStripe, lines: Parameters<typeof newCart>[1], codes: string[] = [], email?: string) {
  const cart = await newCart(shop, lines, codes, email);
  // Direct route fixtures skip createShopApp, which normally binds the dispatch to this shop.
  const res = await withOrg(shop.orgId, () => app.request(`/checkout/${cart.token}?key=${cart.key}`));
  if (res.status !== 200 && res.status !== 303) throw new Error(`checkout did not start: ${res.status} ${await res.text()}`);
  const [checkout] = await shop.ctx.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
  return { cart, checkout, sessionId: checkout.stripeSessionId!, session: stripe.sessions.get(checkout.stripeSessionId!)! };
}

/**
 * Turns "the charge's cumulative amount_refunded" into the refund list Stripe would hold for it: each rise is one new refund
 * (`re_<key>_<n>`, listed with the ones before it); a total at or below what is already listed lists what is there and nothing new.
 */
export function refundHistory() {
  const history = new Map<string, RefundLike[]>();
  return (key: string, cumulative: number): RefundLike[] => {
    const list = history.get(key) ?? [];
    const total = list.reduce((sum, r) => sum + r.amount, 0);
    if (cumulative > total) list.push({ id: `re_${key}_${list.length + 1}`, amount: cumulative - total, created: STRIPE_CREATED + 100 + list.length });
    history.set(key, list);
    return [...list];
  };
}
