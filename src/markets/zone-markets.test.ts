// A shipping zone can span markets (one "North America" zone for a US primary market and a Canadian market). Stripe's address form offers only the
// zone's countries that price in the checkout's own market, so an address the shopper can pick there is never held for being in another market.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orders, shippingRates, shippingZones, shops, variants } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { marketWorld, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

const ADDRESS: Record<string, { country: string; state: string; postalCode: string }> = {
  US: { country: "US", state: "NY", postalCode: "10001" },
  CA: { country: "CA", state: "ON", postalCode: "M5V 1A1" },
};

async function northAmericaZone(w: OrderWorld) {
  const zoneId = randomUUIDv7();
  await w.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "North America", countries: ["US", "CA"], regions: [] });
  await w.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 500n });
}

/** A cart opened in `country` (null: no country context), with a delivery address in `deliveryCountry` when given. */
async function cart(w: OrderWorld, country: string | null, deliveryCountry?: string) {
  const { cart, userErrors } = await writeCart({ ...w.shop.ctx, country }, {
    kind: "create", input: {
      lines: [{ merchandiseId: w.shop.B.gid, quantity: 1 }],
      buyerIdentity: {
        email: "ada@example.com", ...(country ? { countryCode: country } : {}),
        ...(deliveryCountry ? { deliveryAddressPreferences: [{ deliveryAddress: { country: deliveryCountry, address1: "1 Main St", city: "Springfield", zip: ADDRESS[deliveryCountry].postalCode } }] } : {}),
      },
    },
  });
  assert.ok(cart, JSON.stringify(userErrors));
  return cart;
}

/** The countries Stripe offered; each is paid with an address there, on a checkout of its own, and none of those orders is held. */
async function offeredAndNeverHeld(w: OrderWorld, open: () => Promise<Awaited<ReturnType<typeof cart>>>) {
  const first = await startCheckout(w, await open());
  const offered = first.session.params.shipping_address_collection?.allowed_countries ?? [];
  for (const [i, country] of offered.entries()) {
    const { checkout } = i === 0 ? first : await startCheckout(w, await open());
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), currency: checkout.currency.toLowerCase(),
      email: "ada@example.com", paymentIntent: `pi_test_zonemkt_${checkout.id}`, address: ADDRESS[country],
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
    assert.equal(order.holdReason, null, `an address in ${country}, which Stripe offered, was held`);
  }
  return { offered: [...offered].sort(), checkout: first.checkout };
}

describe("a shipping zone that spans two markets", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("zonemkt"); await northAmericaZone(w); });
  after(async () => { await w.done(); });

  test("a cart with no country and no delivery address is offered the primary market's countries only", async () => {
    const { offered, checkout } = await offeredAndNeverHeld(w, () => cart(w, null));
    assert.equal(checkout.marketId, w.us.uuid);
    assert.deepEqual(offered, ["US"]);
  });

  test("a United States storefront is offered the United States only", async () => {
    assert.deepEqual((await offeredAndNeverHeld(w, () => cart(w, "US"))).offered, ["US"]);
  });

  test("a Canadian storefront is offered Canada only", async () => {
    const { offered, checkout } = await offeredAndNeverHeld(w, () => cart(w, "CA"));
    assert.equal(checkout.marketId, w.ca.uuid);
    assert.deepEqual(offered, ["CA"]);
  });

  test("a United States storefront with a delivery address in Canada is offered Canada", async () => {
    assert.deepEqual((await offeredAndNeverHeld(w, () => cart(w, "US", "CA"))).offered, ["CA"]);
  });

  test("a Canadian storefront with a delivery address in the United States is offered the United States", async () => {
    assert.deepEqual((await offeredAndNeverHeld(w, () => cart(w, "CA", "US"))).offered, ["US"]);
  });
});

describe("a shop that sells in one market", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("zonemkt1");
    await w.db.update(shops).set({ currency: "USD", country: "US" }).where(eq(shops.orgId, w.shop.orgId));
    await w.db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, w.shop.orgId));
    await w.ok("POST", "/markets", { name: "United States", primary: true, regions: [{ countryCode: "US" }], currencySettings: { baseCurrency: "USD" } }, 201);
    await northAmericaZone(w);
  });
  after(async () => { await w.done(); });

  test("offers only the active market's assigned country, and refuses an unassigned country at checkout", async () => {
    for (const country of [null, "US"]) {
      const { session } = await startCheckout(w, await cart(w, country));
      assert.deepEqual(session.params.shipping_address_collection?.allowed_countries, ["US"], `storefront ${country}`);
    }
    const made = await cart(w, "CA");
    const sessions = w.stripe.sessions.size;
    const res = await w.app.request(`/checkout/${made.credentials.token}?key=${made.credentials.key}`);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /Choose a country served by this shop/);
    assert.equal(w.stripe.sessions.size, sessions);
  });
});

describe("a zone with no country in the checkout's market", () => {
  let w: MarketWorld;
  before(async () => {
    // A shop with a Canada-only shipping zone and a cart priced in the United States market.
    w = await marketWorld("zonemkt0");
    await w.db.update(shops).set({ country: "CA" }).where(eq(shops.orgId, w.shop.orgId));
    const zoneId = randomUUIDv7();
    await w.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 500n });
  });
  after(async () => { await w.done(); });

  test("refuses the checkout as a destination it does not ship to, offering Stripe nothing", async () => {
    const made = await cart(w, "US");
    const sessions = w.stripe.sessions.size;
    const res = await w.app.request(`/checkout/${made.credentials.token}?key=${made.credentials.key}`);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /We do not ship to US/);
    assert.equal(w.stripe.sessions.size, sessions);
  });
});

// When no zone lists the destination's countries (a "rest of world" zone, or no zones), Stripe is offered the configured list, else the shop's own
// country. That list is filtered by the checkout's market like a zone's countries.
ADDRESS.GB = { country: "GB", state: "", postalCode: "SW1A 1AA" };

async function zone(w: OrderWorld, name: string, countries: string[]) {
  const zoneId = randomUUIDv7();
  await w.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name, countries, regions: [] });
  await w.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Standard", kind: "flat", amountMinor: 500n });
}

for (const setup of ["a US zone and a rest of world zone", "no zones"] as const) {
  describe(`the configured list US, CA, GB with ${setup}`, () => {
    let w: MarketWorld;
    before(async () => {
      w = await marketWorld(setup === "no zones" ? "fbmktnz" : "fbmktrow", { shippingCountries: ["US", "CA", "GB"] });
      if (setup !== "no zones") { await zone(w, "United States", ["US"]); await zone(w, "Rest of world", ["*"]); }
    });
    after(async () => { await w.done(); });

    test("a Canadian storefront is offered Canada only", async () => {
      const { offered, checkout } = await offeredAndNeverHeld(w, () => cart(w, "CA"));
      assert.equal(checkout.marketId, w.ca.uuid);
      assert.deepEqual(offered, ["CA"]);
    });

    test("a British storefront is offered the United Kingdom only", async () => {
      assert.deepEqual((await offeredAndNeverHeld(w, () => cart(w, "GB"))).offered, ["GB"]);
    });

    test("a cart with no country is offered the United States only", async () => {
      assert.deepEqual((await offeredAndNeverHeld(w, () => cart(w, null))).offered, ["US"]);
    });
  });
}

describe("a configured list with no country in the checkout's market", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("fbmktempty", { shippingCountries: ["US"] }); });
  after(async () => { await w.done(); });

  test("refuses the checkout at its start, offering Stripe nothing", async () => {
    const made = await cart(w, "CA");
    const sessions = w.stripe.sessions.size;
    const res = await w.app.request(`/checkout/${made.credentials.token}?key=${made.credentials.key}`);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /We do not ship to CA/);
    assert.equal(w.stripe.sessions.size, sessions);
  });
});

describe("no configured list and no zones: the shop's own country", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("fbmktshop"); });
  after(async () => { await w.done(); });

  test("a cart in the primary market is offered the shop's country", async () => {
    assert.deepEqual((await offeredAndNeverHeld(w, () => cart(w, null))).offered, ["US"]);
  });

  test("a cart in another market is offered that market's countries, so the sale still goes through", async () => {
    const { offered, checkout } = await offeredAndNeverHeld(w, () => cart(w, "CA"));
    assert.equal(checkout.marketId, w.ca.uuid);
    assert.deepEqual(offered, ["CA"]);
  });
});

describe("a one-market shop with a configured list and no zones", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("fbmkt1", { shippingCountries: ["US", "CA"] });
    await w.db.update(shops).set({ currency: "USD", country: "US" }).where(eq(shops.orgId, w.shop.orgId));
    await w.db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, w.shop.orgId));
    await w.ok("POST", "/markets", { name: "United States", primary: true, regions: [{ countryCode: "US" }], currencySettings: { baseCurrency: "USD" } }, 201);
  });
  after(async () => { await w.done(); });

  test("offers only the active market's assigned country, and refuses an unassigned country at checkout", async () => {
    for (const country of [null, "US"]) {
      const { session } = await startCheckout(w, await cart(w, country));
      assert.deepEqual(session.params.shipping_address_collection?.allowed_countries, ["US"], `storefront ${country}`);
    }
    const made = await cart(w, "CA");
    const sessions = w.stripe.sessions.size;
    const res = await w.app.request(`/checkout/${made.credentials.token}?key=${made.credentials.key}`);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /Choose a country served by this shop/);
    assert.equal(w.stripe.sessions.size, sessions);
  });
});
