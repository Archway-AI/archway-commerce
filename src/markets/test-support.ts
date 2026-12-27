// A shop that sells in three markets, for the market tests. Not imported by production code.
//
//   shop currency USD, country US. Variant A (Small) costs 20.00 and B (Large) 10.00, in USD.
//   US  primary market, USD.
//   CA  CAD, converts at 1.36 and puts prices on .99 (USD 20.00 is CAD 26.99, USD 10.00 is CAD 13.99). Variant B has a fixed price of CAD 15.00.
//   GB  GBP, converts at 0.79, whole units, prices include tax. (USD 20.00 is GBP 16.00.)
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { checkouts, discountCodes, orders, shops, variants } from "../db/schema.ts";
import { writeCart } from "../cart/cart.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import { readMarkets } from "./store.ts";
import type { OrderWorld } from "../orders/test-support.ts";

export async function marketWorld(tag: string, opts: { shippingCountries?: string[] } = {}) {
  const w = await orderWorld(tag, opts);
  const { orgId } = w.shop;
  // The seeded shop sells in CAD from Canada; this one is a US shop.
  await w.db.update(shops).set({ currency: "USD", country: "US", flatShippingMinor: 500n }).where(eq(shops.orgId, orgId));
  await w.db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, orgId));
  await w.db.update(discountCodes).set({ currency: "USD" }).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.code, "FIVEOFF")));
  const create = (body: object) => w.ok("POST", "/markets", body, 201);
  const us = (await create({ name: "United States", primary: true, regions: [{ countryCode: "US" }], currencySettings: { baseCurrency: "USD" } })).market;
  const ca = (await create({
    name: "Canada", regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" }, rounding: "ENDS_99", exchangeRate: { rate: "1.36", source: "test" },
    webPresence: { defaultLocale: "en", alternateLocales: ["fr"] },
  })).market;
  const gb = (await create({
    name: "United Kingdom", regions: [{ countryCode: "GB" }], currencySettings: { baseCurrency: "GBP" }, rounding: "WHOLE_UNIT", exchangeRate: { rate: "0.79", source: "test" },
    priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" },
  })).market;
  await w.ok("PUT", `/markets/${ca.uuid}/prices`, { prices: [{ variantId: w.shop.B.gid, price: { amount: "15.00", currencyCode: "CAD" }, compareAtPrice: { amount: "19.00", currencyCode: "CAD" } }] });
  return { ...w, us, ca, gb };
}
export type MarketWorld = Awaited<ReturnType<typeof marketWorld>>;

/** A cart opened by a shopper in `country` (the way `@inContext(country: ...)` does), through the real cart code. */
export async function cartIn(w: OrderWorld, country: string | null, lines: { variant: { gid: string }; quantity: number }[], codes: string[] = [], address?: Record<string, string>) {
  const ctx = { ...w.shop.ctx, country };
  const { cart, userErrors } = await writeCart(ctx, {
    kind: "create", input: { lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity })), discountCodes: codes, buyerIdentity: { email: "ada@example.com", ...(address ? { deliveryAddressPreferences: [{ deliveryAddress: { country, ...address } }] } : {}) } },
  });
  assert.ok(cart, JSON.stringify(userErrors));
  return cart;
}

/** Opens a checkout for a cart and returns its row and its Stripe session. */
export async function startCheckout(w: OrderWorld, cart: Awaited<ReturnType<typeof cartIn>>) {
  const res = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
  assert.ok(res.status === 200 || res.status === 303, `${res.status} ${await res.text()}`);
  const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id), eq(checkouts.status, "open")));
  return { checkout, session: w.stripe.sessions.get(checkout.stripeSessionId!)! };
}

/** A shipping address in each market's country, for a payment whose address must lie in the market the checkout priced in. */
const ADDRESS_IN: Record<string, { country: string; state?: string; postalCode?: string }> = { US: { country: "US", state: "NY", postalCode: "10001" }, GB: { country: "GB", postalCode: "SW1A 1AA" } };

/** The shopper pays: Stripe says the session completed, in the checkout's currency, with an address in its market, and the order comes from it. */
export async function pay(w: OrderWorld, checkout: typeof checkouts.$inferSelect, n: number) {
  const market = checkout.marketId ? (await readMarkets(w.db, w.shop.orgId)).find((m) => m.id === checkout.marketId) : undefined;
  const address = market && !market.countries.includes("CA") ? ADDRESS_IN[market.countries[0]] : undefined;
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), currency: checkout.currency.toLowerCase(),
    paymentStatus: "paid", email: "ada@example.com", paymentIntent: `pi_test_mkt_${n}`, ...(address ? { address } : {}),
  }));
  assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
  return order;
}
