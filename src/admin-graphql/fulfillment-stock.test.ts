// fulfillmentCreate takes the stock of the lines no commitment covers, the same as the REST route: both reach cm.fulfillment.create.
// Overselling is off. The checkout expires and another customer buys the last unit before the first payment arrives.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { discountCodes, inventoryAdjustments, inventoryLevels, orderLines, orders, products, shops, variants } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { cartIn, startCheckout } from "../markets/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { createApp } from "../server.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { parseMoneyToMinor } from "./gids.ts";

type Json = Record<string, any>;

describe("Admin GraphQL fulfillmentCreate and stock the order does not hold", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let key: string;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("agqlstock");
    shop = await seedShop(t.db, { stockA: 1 });
    stripe = new FakeStripe();
    key = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: "agql-stock-token", ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId }),
      outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });
  });
  after(async () => { restoreLog(); await t.drop(); });

  const gql = async (query: string, variables: Json = {}): Promise<Json> => {
    const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key }, body: JSON.stringify({ query, variables }) });
    return await res.json() as Json;
  };
  const level = async () => (await t.pool.query("select on_hand, committed, reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [shop.orgId, shop.A.id])).rows[0] as { on_hand: number; committed: number; reserved: number };
  const violations = async () => (await t.pool.query((await import("node:fs")).readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8"))).rows;

  const FULFIL = `mutation($fulfillment: FulfillmentInput!) {
    fulfillmentCreate(fulfillment: $fulfillment) { fulfillment { id status totalQuantity } userErrors { field message code } }
  }`;

  test("a refusal comes back as a userError that names the line and moves nothing; after a restock the fulfilment takes the unit from on hand", async () => {
    const { orgId, A } = shop;
    const started = await beginCheckout(app as never, shop, stripe, [{ variant: A, quantity: 1 }]);
    const session = sessionObject({ checkoutId: started.checkout.id, orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentIntent: "pi_agql_stock" });
    assert.equal((await deliver(app as never, orgId, stripeEvent("checkout.session.expired", { ...session, status: "expired", payment_status: "unpaid", payment_intent: null }))).status, 200);
    // Another customer buys the unit; the first customer's payment then arrives.
    const other = await beginCheckout(app as never, shop, stripe, [{ variant: A, quantity: 1 }], [], "other@example.com");
    assert.equal((await deliver(app as never, orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: other.checkout.id, orgId, sessionId: other.sessionId, amountTotal: Number(other.checkout.totalMinor), paymentIntent: "pi_agql_other", email: "other@example.com",
    })))).status, 200);
    assert.equal((await deliver(app as never, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    assert.match(order.attentionReason ?? "", /Stock not reserved/);
    assert.deepEqual(await level(), { on_hand: 1, committed: 1, reserved: 0 });

    const found = await gql(`query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 5) { nodes { id } } } }`, { id: `gid://shopify/Order/${order.legacyId}` });
    assert.equal(found.errors, undefined, JSON.stringify(found.errors));
    const input = { fulfillment: { notifyCustomer: false, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: found.data.order.fulfillmentOrders.nodes[0].id }] } };

    const refused = await gql(FULFIL, input);
    assert.equal(refused.errors, undefined, JSON.stringify(refused.errors));
    assert.equal(refused.data.fulfillmentCreate.fulfillment, null);
    assert.match(refused.data.fulfillmentCreate.userErrors[0].message, /Tee \(Small\)/);
    assert.deepEqual(await level(), { on_hand: 1, committed: 1, reserved: 0 }, "nothing moved");
    assert.equal((await t.pool.query("select count(*)::int as n from base.cm__fulfillments where org_id = $1 and order_id = $2", [orgId, order.id])).rows[0].n, 0);
    assert.deepEqual(await violations(), []);

    // Staff restock one unit, then ship.
    await t.pool.query("update base.cm__inventory_levels set on_hand = on_hand + 1 where org_id = $1 and variant_id = $2", [orgId, A.id]);
    await t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 1, 'received')", [orgId, A.id, shop.locationId]);
    const made = await gql(FULFIL, input);
    assert.equal(made.errors, undefined, JSON.stringify(made.errors));
    assert.deepEqual(made.data.fulfillmentCreate.userErrors, []);
    assert.equal(made.data.fulfillmentCreate.fulfillment.status, "SUCCESS");
    assert.deepEqual(await level(), { on_hand: 1, committed: 1, reserved: 0 }, "on hand dropped by the shipped unit; the other customer's commitment is untouched");
    assert.deepEqual(await violations(), []);
  });
});

describe("Admin GraphQL order subtotal and fulfillment prices", () => {
  let w: OrderWorld;
  const gift = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/13" };

  before(async () => {
    w = await orderWorld("agqlmarketdiscount");
    const { db, shop: { orgId, locationId, A, B } } = w;
    const [tee] = await db.select({ productId: variants.productId }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, A.id)));
    const giftProduct = randomUUIDv7();
    await db.insert(products).values({ orgId, id: giftProduct, legacyId: 101n, handle: "gift", title: "Gift" });
    await db.insert(variants).values({ orgId, id: gift.id, legacyId: 13n, productId: giftProduct, title: "Default Title", position: 1, priceMinor: 688n, currency: "CAD" });
    await db.insert(inventoryLevels).values({ orgId, variantId: gift.id, locationId, onHand: 5 });
    await db.insert(inventoryAdjustments).values({ orgId, id: randomUUIDv7(), variantId: gift.id, locationId, onHandDelta: 5, reason: "seed" });
    await db.insert(discountCodes).values([
      { orgId, id: randomUUIDv7(), code: "PRODUCT10", class: "product", kind: "percentage", percentOff: "10.00", appliesTo: "products", productIds: [tee.productId] },
      { orgId, id: randomUUIDv7(), code: "GIFTFREE", class: "product", kind: "percentage", percentOff: "100.00", appliesTo: "products", productIds: [giftProduct] },
    ]);
    await db.update(shops).set({ flatShippingMinor: 56n, taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
    await w.ok("POST", "/markets", { name: "Canada", primary: true, regions: [{ countryCode: "CA" }], currencySettings: { baseCurrency: "CAD" } }, 201);
    const { market } = await w.ok("POST", "/markets", {
      name: "United States", regions: [{ countryCode: "US" }], currencySettings: { baseCurrency: "USD" }, exchangeRate: { rate: "0.73" },
    }, 201);
    await w.ok("PUT", `/markets/${market.uuid}/prices`, { prices: [
      { variantId: A.gid, price: { amount: "5.00", currencyCode: "USD" } },
      { variantId: B.gid, price: { amount: "8.16", currencyCode: "USD" } },
      { variantId: gift.gid, price: { amount: "5.02", currencyCode: "USD" } },
    ] });
  });
  after(async () => { await w?.done(); });

  async function place(code: string | null, items: { gid: string }[], tax: number) {
    const { orgId } = w.shop;
    const address = { address1: "1 Main St", city: "Boston", province: "MA", zip: "02108" };
    w.stripe.taxAmount = tax;
    const cart = await cartIn(w, "US", items.map((variant) => ({ variant, quantity: 1 })), code ? [code] : [], address);
    const { checkout } = await startCheckout(w, cart);
    const session = sessionObject({
      checkoutId: checkout.id, orgId, sessionId: checkout.stripeSessionId!, currency: "usd", paymentIntent: `pi_market_${checkout.id}`,
      amountTotal: Number(checkout.totalMinor) + tax, address: { country: "US", state: "MA", postalCode: address.zip }, tax: { amount: tax },
    });
    const result = await deliver(w.app, orgId, stripeEvent("checkout.session.completed", {
      ...session, shipping_cost: { amount_subtotal: Number(checkout.shippingMinor), amount_tax: 0 },
      line_items: { has_more: false, data: (checkout.lines as SnapshotLine[]).map((line) => ({ metadata: { cart_line_id: line.lineId }, amount_tax: tax })) },
    }));
    assert.equal(result.status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkout.id)));
    assert.ok(order);
    return order;
  }

  async function readOrder(legacyId: bigint, fields: string) {
    const response = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({
        query: `query($id: ID!) { order(id: $id) { ${fields} } }
          fragment Amount on MoneyBag { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }`,
        variables: { id: `gid://shopify/Order/${legacyId}` },
      }),
    });
    assert.equal(response.status, 200);
    const data = await response.json() as Json;
    assert.equal(data.errors, undefined, JSON.stringify(data.errors));
    return data.data.order;
  }

  function assertMoneyBag(bag: Json, shopMinor: bigint, presentmentMinor: bigint) {
    assert.equal(bag.shopMoney.currencyCode, "CAD");
    assert.equal(bag.presentmentMoney.currencyCode, "USD");
    assert.deepEqual([parseMoneyToMinor(bag.shopMoney.amount, "CAD"), parseMoneyToMinor(bag.presentmentMoney.amount, "USD")],
      [shopMinor, presentmentMinor]);
  }

  test("A taxed staged quantity increase excludes the added tax from the market current subtotal", async () => {
    const order = await place(null, [w.shop.A], 50);
    assert.deepEqual([order.subtotalMinor, order.shippingMinor, order.taxMinor], [500n, 41n, 50n]);
    const [line] = await w.db.select({ id: orderLines.id }).from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${calculatedOrder.id}/line-items/${line.id}/quantity`, { quantity: 2 });
    const { orderEdit } = await w.ok("POST", `/edit-sessions/${calculatedOrder.id}/commit`, {}, 201);
    assert.deepEqual([orderEdit.priceDifferenceMinor, orderEdit.taxDifferenceMinor], ["550", "50"]);

    const graph = await readOrder(order.legacyId, "currentSubtotalPriceSet { ...Amount } currentTotalPriceSet { ...Amount }");
    assertMoneyBag(graph.currentSubtotalPriceSet, 1369n, 1000n);
    assertMoneyBag(graph.currentTotalPriceSet, 1562n, 1141n);
  });

  test("Native fulfillment GraphQL returns its two lines in order-line ID order", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
    assert.equal(order.currency.trim(), (order.shopCurrency ?? order.currency).trim());
    const lines = await w.db.select({ id: orderLines.id }).from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.id));
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {
      lines: [...lines].reverse().map(({ id }) => ({ orderLineId: id, quantity: 1 })),
    }, 201);
    const graph = await readOrder(order.legacyId, "totalPriceSet { ...Amount } fulfillments(first: 1) { fulfillmentLineItems(first: 2) { nodes { lineItem { id } } } }");
    assert.deepEqual(graph.totalPriceSet.shopMoney, graph.totalPriceSet.presentmentMoney);
    assert.deepEqual(graph.fulfillments[0].fulfillmentLineItems.nodes.map((node: Json) => node.lineItem.id),
      lines.map(({ id }) => `gid://shopify/LineItem/${id}`));
  });

  for (const [name, code] of [["Order-wide code", "SAVE10"], ["Product-specific code", "PRODUCT10"]]) {
    test(`${name} keeps gross as the fulfillment line's discounted total`, async () => {
      const order = await place(code, [w.shop.A], 28);
      assert.deepEqual([order.subtotalMinor, order.discountMinor, order.shippingMinor, order.taxMinor], [500n, 50n, 41n, 28n]);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      const graph = await readOrder(order.legacyId, `fulfillments(first: 1) { fulfillmentLineItems(first: 1) { nodes {
        originalTotalSet { ...Amount } discountedTotalSet { ...Amount } lineItem { totalDiscountSet { ...Amount } }
      } } }`);
      const [line] = graph.fulfillments[0].fulfillmentLineItems.nodes;
      assertMoneyBag(line.lineItem.totalDiscountSet, 68n, 50n);
      assertMoneyBag(line.originalTotalSet, 685n, 500n);
      assertMoneyBag(line.discountedTotalSet, 685n, 500n);
    });
  }

  test("A free-product code gives the full discount to the gift in the order webhook and GraphQL", async () => {
    const order = await place("GIFTFREE", [w.shop.B, gift], 0);
    assert.deepEqual([order.shopSubtotalMinor, order.shopDiscountMinor], [1805n, 688n]);
    const hook = (await w.rendered("orders/create")).find(({ row }) => String(row.id) === String(order.legacyId))?.body;
    assert.ok(hook);
    const graph = await readOrder(order.legacyId, `lineItems(first: 2) { nodes { id originalTotalSet { ...Amount } totalDiscountSet { ...Amount } } }`);
    for (const [title, shopGross, shopDiscount, gross, discount] of [
      ["Tee", 1117n, 0n, 816n, 0n], ["Gift", 688n, 688n, 502n, 502n],
    ] as const) {
      const line: Json = hook.line_items.find((item: Json) => item.title === title);
      assert.equal(parseMoneyToMinor(line.price_set.shop_money.amount, "CAD"), shopGross);
      assert.equal(parseMoneyToMinor(line.total_discount_set.shop_money.amount, "CAD"), shopDiscount);
      const admin = graph.lineItems.nodes.find((item: Json) => item.id === line.admin_graphql_api_id);
      assertMoneyBag(admin.originalTotalSet, shopGross, gross);
      assertMoneyBag(admin.totalDiscountSet, shopDiscount, discount);
    }
  });
});
