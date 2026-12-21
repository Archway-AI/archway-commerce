// Shared setup for the subscription tests: the whole app (storefront, checkout, webhooks, admin and Customer Account routes) over a throwaway
// database, a shop with one selling plan group made through the real admin route, carts made with the real cart code, and Stripe-shaped
// subscription events. Not imported by production code.
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { FakeStripe, STRIPE_CREATED, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { ADMIN_TOKEN, customerApp, newClient, signIn } from "../customer/test-support.ts";
import type { Client, CustomerTestApp } from "../customer/test-support.ts";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, products, shops } from "../db/schema.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { createApp } from "../server.ts";
import { and } from "drizzle-orm";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { seedKey } from "../governance/test-support.ts";

export const STOREFRONT_TOKEN = "subscriptions-test-token";
export type Json = Record<string, any>;

export type World = Awaited<ReturnType<typeof world>>;

export async function registerBillingRoute(db: Db, orgId: string) {
  return withOrg(orgId, async () => {
    const merchantRef = `acct_${orgId.replaceAll("-", "")}`;
    const account = await registerPaymentAccount(db, orgId, { paymentProvider: "stripe", merchantRef, accepting: true, live: false });
    const merchant = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: merchantRef });
    return { paymentProvider: "stripe" as const, providerAccountId: account.id, merchantAccountId: merchant.id };
  });
}

/**
 * Everything a subscription test needs. `t.drop()` when done. `flatShippingMinor` is the shop's shipping (500 by default): a renewal's invoice bills
 * it every cycle (renewal-shipping.test.ts), so a test whose renewal invoices bill the lines alone sets it to 0, a shop that ships free.
 */
export async function world(tag: string, opts: { flatShippingMinor?: bigint; adminBucketSize?: number; /** Settings of the checkout routes, such as the customer secret. */ checkout?: Partial<CheckoutDeps> } = {}) {
  const t = await testDatabase(tag);
  const shop = await seedShop(t.db, { stockA: 1000, stockB: 1000, flatShippingMinor: opts.flatShippingMinor });
  await registerBillingRoute(t.db, shop.orgId);
  await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT_TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
  await seedKey(t.db, shop.orgId, ADMIN_TOKEN);
  const stripe = new FakeStripe();
  const seed = customerApp(t.db, stripe);
  const app = await createApp(t.db, fakeDeps(stripe, opts.checkout), {
    admin: {}, outbox: outboxDepsFromEnv({}), email: seed.deps.email, customer: seed.deps,
    adminGraphql: { cost: { maximumAvailable: opts.adminBucketSize } },
  });
  const c: CustomerTestApp = { ...seed, app };
  const [product] = await t.db.select().from(products).where(eq(products.orgId, shop.orgId));
  const client: Client = await newClient(t.db, shop.orgId);
  const admin = (path: string, body: Json = {}, method = "POST", token = ADMIN_TOKEN) =>
    app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: method === "GET" ? undefined : JSON.stringify(body) });
  const storefront = async (query: string, variables: Json = {}) => {
    const res = await app.request("/api/2026-10/graphql.json", { method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": STOREFRONT_TOKEN }, body: JSON.stringify({ query, variables }) });
    return { status: res.status, json: (await res.json()) as { data?: any; errors?: any[] } };
  };
  return { t, shop, stripe, c, app, product, client, admin, storefront, signIn: (email: string) => signIn(c, client, email) };
}

/** The plan group every test uses: delivery every week at 10 percent off, or every month at 5.00 off each unit. */
export const GROUP_BODY = (productId: string) => ({
  name: "Subscribe and save", options: ["Delivery every"], productIds: [productId],
  plans: [
    { name: "Every week", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 }, adjustment: { type: "percentage", value: 10 } },
    { name: "Every month", options: ["1 month"], billing: { interval: "MONTH", intervalCount: 1 }, adjustment: { type: "fixed_amount", value: 500 } },
  ],
});

/** A cart made with the real cart code. `plan` is a plan's gid; `attributes` are the cart's own (the order's note_attributes). */
export async function planCart(shop: Shop, lines: { variant: { gid: string }; quantity: number; plan?: string }[], email = "sub@example.com", attributes?: { key: string; value: string }[]) {
  const { cart, userErrors } = await writeCart(shop.ctx, {
    kind: "create", input: { lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity, ...(l.plan ? { sellingPlanId: l.plan } : {}) })), buyerIdentity: { email }, ...(attributes ? { attributes } : {}) },
  });
  if (!cart) throw new Error(`cart was not created: ${JSON.stringify(userErrors)}`);
  return { token: cart.credentials.token, key: cart.credentials.key, id: cart.cart.id, cart };
}

/** Starts the checkout of a cart through the real route and returns the open checkout with its fake Stripe session. */
export async function startCheckout(w: World, cart: { token: string; key: string; id: string }) {
  const res = await withOrg(w.shop.orgId, () => w.app.request(`/checkout/${cart.token}?key=${cart.key}`));
  if (res.status !== 200 && res.status !== 303) throw new Error(`checkout did not start: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const [checkout] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
  return { checkout, sessionId: checkout.stripeSessionId!, session: w.stripe.sessions.get(checkout.stripeSessionId!)! };
}

export const IDS = { subscription: "sub_test_1", customer: "cus_test_1", firstInvoice: "in_test_1" };

/**
 * The subscription Stripe makes when a subscription session completes, unless the test already gave FakeStripe one: the session's recurring prices
 * as its items, each on a product of its own made from the line's product_data (FakeStripe.sessionProducts), and no coupon.
 */
function holdSessionSubscription(w: World, started: Awaited<ReturnType<typeof startCheckout>>, subscription: string) {
  if (w.stripe.subscriptionObjects.has(subscription)) return;
  const recurring = (started.session.params.line_items ?? []).filter((l) => l.price_data?.recurring);
  const data = recurring.map((l, i) => {
    const product = `prod_session_${subscription}_${i}`;
    w.stripe.sessionProducts.set(product, l.price_data!.product_data as never);
    const p = l.price_data!;
    return { id: `si_session_${subscription}_${i}`, object: "subscription_item" as const, quantity: l.quantity ?? 1,
      price: { id: `price_session_${subscription}_${i}`, product, unit_amount: Number(p.unit_amount), currency: p.currency, tax_behavior: p.tax_behavior ?? "unspecified" } };
  });
  w.stripe.subscriptionObjects.set(subscription, { id: subscription, object: "subscription", status: "active", customer: IDS.customer, metadata: { ...started.session.params.subscription_data?.metadata },
    items: { object: "list", data, has_more: false }, discounts: [] });
}

/** `checkout.session.completed` of a subscription session, as Stripe sends it; FakeStripe holds the subscription the session made from then on. */
export const subscriptionSessionEvent = (w: World, started: Awaited<ReturnType<typeof startCheckout>>,
  over: { email?: string; subscription?: string; invoice?: string; address?: { country: string; state?: string; postalCode?: string } } = {}) =>
  (holdSessionSubscription(w, started, over.subscription ?? IDS.subscription), stripeEvent("checkout.session.completed", {
    ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email: over.email ?? "sub@example.com", paymentIntent: null, address: over.address }),
    mode: "subscription", subscription: over.subscription ?? IDS.subscription, customer: IDS.customer, invoice: over.invoice ?? IDS.firstInvoice,
    // Stripe echoes the session's own metadata (with the recurring shipping it asked for).
    metadata: { ...started.session.params.metadata },
  }));

/**
 * Cycle 1's date (Stripe's current_period_end, in seconds) for every test subscription: 00:00 UTC on the 6th of the first month whose 6th is at least
 * four weeks after the run starts. It moves with the run because the product refuses a cycle in the past, so a fixed date fails once the calendar
 * passes it. Stripe's `created` (STRIPE_CREATED) is nine days and eight hours after it, as 1_800_000_000 was after 2027-01-06. Tests name their
 * other dates as days from it (cycleDay).
 */
export const NEXT_PERIOD_END = STRIPE_CREATED - 9 * 86_400 - 8 * 3600;
/** The instant `days` days after cycle 1's date, at `time` UTC ("HH:MM", "HH:MM:SS" or "HH:MM:SS.mmm"). */
export const cycleDay = (days: number, time = "00:00") => new Date(NEXT_PERIOD_END * 1000 + days * 86_400_000 + Date.parse(`1970-01-01T${time}Z`));
/** The same instant in Stripe's seconds. */
export const cycleSeconds = (days: number, time = "00:00") => cycleDay(days, time).getTime() / 1000;
/** An instant as the GraphQL API writes it: ISO 8601 with no milliseconds. */
export const gqlTime = (d: Date) => d.toISOString().replace(".000Z", "Z");
/** The metadata Archway gives a subscription: its org, and the checkout that started it (none for a contract made through the Admin API). */
const subscriptionMetadata = (w: World, checkoutId: string | null) => ({ org_id: w.shop.orgId, ...(checkoutId ? { checkout_id: checkoutId } : {}) });
export const subscriptionObject = (w: World, checkoutId: string | null, over: Json = {}) => ({
  id: IDS.subscription, object: "subscription", status: "active", customer: IDS.customer, current_period_end: NEXT_PERIOD_END,
  metadata: subscriptionMetadata(w, checkoutId), ...over,
});
export const subscriptionEvent = (w: World, type: "created" | "updated" | "deleted", checkoutId: string | null, over: Json = {}) =>
  stripeEvent(`customer.subscription.${type}`, subscriptionObject(w, checkoutId, over));

let invoiceCounter = 100;
/** An invoice of the subscription, in the shape of an API version that puts the subscription under `parent`. */
/** `intent: null` is the shape of API version 2026-11-18.endive: the invoice names no payment intent, its payments list does (FakeStripe.paidInvoice). */
export const invoiceObject = (w: World, checkoutId: string | null, o: { id?: string; reason?: "subscription_create" | "subscription_cycle" | "subscription_update"; total: number; paid?: number; tax?: number; periodEnd?: number; intent?: string | null; currency?: string; subscription?: string }) => ({
  id: o.id ?? `in_test_${++invoiceCounter}`, object: "invoice", billing_reason: o.reason ?? "subscription_cycle", currency: o.currency ?? "cad", total: o.total, amount_paid: o.paid ?? o.total, amount_due: o.total,
  total_taxes: o.tax ? [{ amount: o.tax }] : [], created: STRIPE_CREATED, ...(o.intent === null ? {} : { payment_intent: o.intent ?? `pi_${o.id ?? invoiceCounter}` }),
  parent: { subscription_details: { subscription: o.subscription ?? IDS.subscription, metadata: subscriptionMetadata(w, checkoutId) } },
  lines: { data: [{ period: { start: NEXT_PERIOD_END - 86400 * 30, end: o.periodEnd ?? NEXT_PERIOD_END } }] },
});
export { ADMIN_TOKEN, deliver };
