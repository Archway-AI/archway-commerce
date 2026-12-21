import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { landedCostAccounts, locations, orders, shops, variants } from "../db/schema.ts";
import { deliver, fakeDeps, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testApp } from "../checkout/test-support.ts";
import { startCheckout } from "../checkout/start.ts";
import { withLandedCostPort } from "./provider.ts";
import { FakeZonos } from "./fake-zonos.ts";
import { zonosLandedCost } from "./zonos-adapter.ts";

export async function zonosCart(db: Db, quantity = 1) {
  const shop = await seedShop(db, { stockA: quantity });
  const { orgId } = shop;
  const fake = new FakeZonos();
  fake.now = Date.now();
  const port = zonosLandedCost({ environment: "sandbox", credentialToken: fake.credentialToken, transport: fake.transport, now: () => fake.now });
  const account = { orgId, id: randomUUID(), landedCostProvider: "zonos" as const, accountRef: port.accountRef! };
  await db.insert(landedCostAccounts).values(account);
  await db.update(shops).set({ country: "US", landedCostProvider: "zonos", landedCostAccountId: account.id }).where(eq(shops.orgId, orgId));
  await db.update(locations).set({ address: { countryCode: "US" } }).where(eq(locations.orgId, orgId));
  await db.update(variants).set({ hsCode: "610910", countryOfOrigin: "US", weightGrams: 250 }).where(eq(variants.orgId, orgId));
  const cart = await newCart(shop, [{ variant: shop.A, quantity }], [], "ada@example.com",
    { country: "CA", province: "ON", address1: "1 King St", city: "Toronto", zip: "M5V 2T6", lastName: "Lovelace" });
  const stripe = new FakeStripe();
  const deps = { ...fakeDeps(stripe), shippingCountries: ["CA"], stripe };
  return { shop, fake, port, cart, stripe, deps };
}

export async function paidDdp(db: Db, quantity = 1) {
  return payDdpCart(db, await zonosCart(db, quantity));
}

export async function payDdpCart(db: Db, fixture: Awaited<ReturnType<typeof zonosCart>>) {
  const { shop, cart, deps } = fixture;
  const { orgId } = shop;
  const page = await withOrg(orgId, () => withLandedCostPort(fixture.port, () => startCheckout(db, deps, cart.token, cart.key)));
  assert.equal(page.kind, "page");
  assert.equal(page.checkout.landedCostMode, "ddp");
  const session = sessionObject({ orgId, checkoutId: page.checkout.checkoutId, sessionId: page.sessionId, amountTotal: Number(page.checkout.totalMinor) });
  const response = await deliver(testApp(db, deps), orgId, stripeEvent("checkout.session.completed", session));
  assert.equal(response.status, 200, await response.text());
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  assert.equal(order.financialStatus, "paid");
  return { ...fixture, order };
}
