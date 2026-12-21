// P2-8: a bundle line reserves quantity × each component's quantity of the components. When that product passes what a stock level can hold
// (a Postgres integer), the checkout is refused with the shopper's out-of-stock answer, not a 500 from the database.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { bundleComponents, checkouts, inventoryLevels, products, variants } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { newCart } from "./test-support.ts";

describe("a bundle whose component demand passes the integer range", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("bundleqtylimit"); });
  after(async () => { await w.done(); });

  test("is refused as out of stock, reserves nothing and opens no checkout", async () => {
    const orgId = w.shop.orgId;
    const productId = randomUUIDv7();
    await w.db.insert(products).values({ orgId, id: productId, legacyId: 800n, handle: "penny-kit", title: "Penny kit" });
    const bundleId = randomUUIDv7(), partId = randomUUIDv7();
    await w.db.insert(variants).values([
      { orgId, id: bundleId, legacyId: 801n, productId, title: "Kit", position: 1, priceMinor: 1n, currency: "CAD", requiresShipping: false },
      { orgId, id: partId, legacyId: 802n, productId, title: "Part", position: 2, priceMinor: 1n, currency: "CAD", requiresShipping: false, inventoryPolicy: "continue" },
    ]);
    await w.db.insert(inventoryLevels).values({ orgId, variantId: partId, locationId: w.shop.locationId, onHand: 0, allowOversell: true });
    await w.db.insert(bundleComponents).values({ orgId, bundleVariantId: bundleId, componentVariantId: partId, quantity: 1000 });

    // 2,500,000 kits cost 25,000.00 CAD, under Stripe's limit; their parts are 2,500,000,000 units, over 2^31 - 1.
    const cart = await newCart(w.shop, [{ variant: { gid: "gid://shopify/ProductVariant/801" }, quantity: 2_500_000 }]);
    const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
    const body = await res.text();
    assert.notEqual(res.status, 500, body);
    assert.match(body, /out of stock/i);
    const open = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cart.id)));
    assert.deepEqual(open.map((c) => c.status).filter((s) => s === "open"), []);
    const [level] = await w.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, partId)));
    assert.equal(level.reserved, 0);
  });

  // Each cart is under the range, but the second one's parts added to the first's reservation are not.
  test("a checkout whose parts would take the level's reservation past it is refused as out of stock, and a small one still opens", async () => {
    const orgId = w.shop.orgId;
    const productId = randomUUIDv7();
    await w.db.insert(products).values({ orgId, id: productId, legacyId: 810n, handle: "penny-kit-2", title: "Penny kit 2" });
    const bundleId = randomUUIDv7(), partId = randomUUIDv7();
    await w.db.insert(variants).values([
      { orgId, id: bundleId, legacyId: 811n, productId, title: "Kit", position: 1, priceMinor: 1n, currency: "CAD", requiresShipping: false },
      { orgId, id: partId, legacyId: 812n, productId, title: "Part", position: 2, priceMinor: 1n, currency: "CAD", requiresShipping: false, inventoryPolicy: "continue" },
    ]);
    await w.db.insert(inventoryLevels).values({ orgId, variantId: partId, locationId: w.shop.locationId, onHand: 0, allowOversell: true });
    await w.db.insert(bundleComponents).values({ orgId, bundleVariantId: bundleId, componentVariantId: partId, quantity: 1000 });
    const reserved = async () => (await w.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, partId))))[0].reserved;
    const open = async (kits: number) => {
      const cart = await newCart(w.shop, [{ variant: { gid: "gid://shopify/ProductVariant/811" }, quantity: kits }]);
      const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
      const opened = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cart.id), eq(checkouts.status, "open")));
      return { status: res.status, body: await res.text(), opened: opened.length };
    };

    const first = await open(1_500_000);
    assert.ok(first.status === 200 || first.status === 303, first.body);
    assert.equal(await reserved(), 1_500_000_000);

    // 700,000 more kits are 700,000,000 parts: 2,200,000,000 in all, over 2^31 - 1.
    const second = await open(700_000);
    assert.equal(second.status, 409, second.body);
    assert.match(second.body, /out of stock/i);
    assert.equal(second.opened, 0);
    assert.equal(await reserved(), 1_500_000_000);

    const small = await open(100);
    assert.ok(small.status === 200 || small.status === 303, small.body);
    assert.equal(small.opened, 1);
    assert.equal(await reserved(), 1_500_100_000);
  });
});
