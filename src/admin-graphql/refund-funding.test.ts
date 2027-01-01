import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { issueTokens } from "../customer/store.ts";
import { availableStoreCreditMinor } from "../customer/store-credit-tender.ts";
import { carts, checkouts, customerAccountClients, orders } from "../db/schema.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";

let world: OrderWorld;
before(async () => {
  world = await orderWorld("paymentparents");
  await world.t.pool.query("update base.cm__shops set flat_shipping_minor=500 where org_id=$1", [world.shop.orgId]);
});
after(async () => { await world?.done(); });

type Refund = {
  id: string;
  totalRefundedSet: { shopMoney: { amount: string } };
  transactions: { nodes: { gateway: string; amountSet: { shopMoney: { amount: string } } }[] };
  refundLineItems: { nodes: { restockType: string }[] };
};
const fields = `id totalRefundedSet { shopMoney { amount } }
  transactions(first: 10) { nodes { gateway amountSet { shopMoney { amount } } } }
  refundLineItems(first: 10) { nodes { restockType } }`;

async function readBack(orderId: string, expected: Refund) {
  const response = await world.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: `query($orderId:ID!,$id:ID!) {
      refund(id:$id) { ${fields} }
      order(id:$orderId) { refunds { ${fields} } }
    }`, variables: { orderId, id: expected.id } }),
  });
  const body = await response.json() as { errors?: unknown[]; data: { refund: Refund; order: { refunds: Refund[] } } };
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  assert.deepEqual(body.data.refund, expected);
  assert.deepEqual(body.data.order.refunds.find((r) => r.id === expected.id), expected);
  return body.data.order.refunds;
}

async function refund(input: object, key: string = randomUUID()) {
  const response = await world.app.request("/admin/api/2026-10/graphql.json", {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: `mutation($input: RefundInput!, $key: String!) {
      refundCreate(input: $input) @idempotent(key: $key) { refund { ${fields} } userErrors { field message } }
    }`, variables: { input, key } }),
  });
  const body = await response.json() as {
    errors?: unknown[];
    data: { refundCreate: { refund: Refund | null; userErrors: {field: string[]; message: string}[] } };
  };
  assert.equal(body.errors, undefined, JSON.stringify(body.errors));
  return body.data.refundCreate;
}

test("a refund refuses the wrong payment, order, currency and kind before creating any refund", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const orderId = `gid://shopify/Order/${order.legacyId}`;
  const tx = { orderId, amount: "1.00", kind: "REFUND", gateway: "stripe" };
  const calls = world.stripe.refundCalls.length;
  for (const wrong of [
    { parentId: `gid://shopify/OrderTransaction/${randomUUID()}` },
    { orderId: "gid://shopify/Order/999999999" },
    { gateway: "gift_card" }, { kind: "SALE" },
  ]) {
    const result = await refund({ orderId, transactions: [{ ...tx, ...wrong }] });
    assert.equal(result.refund, null, JSON.stringify(wrong));
    assert.deepEqual(result.userErrors[0]?.field, ["input", "transactions", "0", Object.keys(wrong)[0]]);
  }
  const wrongCurrency = await refund({ orderId, currency: "USD", transactions: [tx] });
  assert.deepEqual(wrongCurrency.userErrors[0]?.field, ["input", "currency"]);
  assert.equal(world.stripe.refundCalls.length, calls);
  assert.equal((await world.t.pool.query("select id from base.cm__refunds where order_id=$1", [order.id])).rowCount, 0);
});

test("the quote, approved parents and two provider effects agree after a paid edit", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const line = (await world.t.pool.query("select id from base.cm__order_lines where order_id=$1", [order.id])).rows[0].id;
  const path = `/orders/${order.number}`;
  const { calculatedOrder } = await world.ok("POST", path + "/edit-sessions", {}, 201);
  const session = `/edit-sessions/${calculatedOrder.id}`;
  await world.ok("PUT", `${session}/line-items/${line}/quantity`, { quantity: 2 });
  const { orderEdit } = await world.ok("POST", session + "/commit", { collectBalance: "payment_link", by: "owner" }, 201);
  const link = [...world.stripe.sessions.entries()].find(([, s]) => (s.params.metadata as { order_edit_id?: string })?.order_edit_id === orderEdit.id);
  assert.ok(link);
  const intent = "pi_second_sale";
  const delivered = await deliver(world.app, world.shop.orgId, stripeEvent("checkout.session.completed", {
    id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid",
    status: "complete", amount_total: 1000, currency: "cad", payment_intent: intent,
  }));
  assert.equal(delivered.status, 200);
  const { rows } = await world.t.pool.query("select id, provider_payment_id from base.cm__payment_transactions where order_id=$1 and kind='sale'", [order.id]);
  const parent = (key: string | null) => rows.find(r => r.provider_payment_id === key).id;
  const { suggestedRefund } = await world.ok("POST", path + "/refunds/suggest", { shipping: { fullRefund: true } });
  assert.deepEqual(suggestedRefund.suggestedTransactions, [{
    kind: "REFUND", gateway: "stripe", amountMinor: "500", maximumRefundableMinor: "1000", parentTransactionId: parent(intent),
  }]);
  const orderId = `gid://shopify/Order/${order.legacyId}`;
  const tx = (payment: string | null, amount: string) => ({
    orderId, gateway: "stripe", kind: "REFUND", parentId: `gid://shopify/OrderTransaction/${parent(payment)}`, amount,
  });
  const calls = world.stripe.refundCalls.length;
  const wrong = await refund({ orderId, transactions: [tx(order.stripePaymentIntentId, "15.00")] });
  assert.equal(wrong.refund, null);
  assert.equal(world.stripe.refundCalls.length, calls);
  const key = randomUUID();
  const request = { orderId, transactions: [tx(intent, "10.00"), tx(order.stripePaymentIntentId, "5.00")] };
  const made = await refund(request, key);
  assert.deepEqual(made.userErrors, []);
  assert.ok(made.refund);
  assert.equal(made.refund.totalRefundedSet.shopMoney.amount, "15.0");
  assert.deepEqual(made.refund.transactions.nodes.map(t => t.amountSet.shopMoney.amount).sort(), ["10.0", "5.0"]);
  assert.deepEqual(await readBack(orderId, made.refund), [made.refund]);
  assert.deepEqual(await refund(request, key), made);
  assert.deepEqual(world.stripe.refundCalls.slice(calls).map(c => [c.params.payment_intent, c.params.amount]),
    [[intent, 1000], [order.stripePaymentIntentId, 500]]);
  const booked = await world.t.pool.query("select amount_minor from base.cm__refunds where order_id=$1 order by amount_minor", [order.id]);
  assert.deepEqual(booked.rows.map(r => r.amount_minor), ["500", "1000"]);
});

test("CANCEL releases exactly one committed unit and a retry cannot restock it twice", async () => {
  const order = await world.place([{ variant: world.shop.B, quantity: 1 }]);
  const line = (await world.t.pool.query("select id from base.cm__order_lines where order_id=$1", [order.id])).rows[0];
  const committed = async () => (await world.t.pool.query(
    "select sum(committed)::int as units from base.cm__inventory_levels where org_id=$1 and variant_id=$2",
    [world.shop.orgId, world.shop.B.id],
  )).rows[0].units;
  const before = await committed();
  const orderId = `gid://shopify/Order/${order.legacyId}`;
  const input = { orderId, notify: false, refundLineItems: [{
    lineItemId: `gid://shopify/LineItem/${line.id}`, quantity: 1, restockType: "CANCEL",
  }] };
  const bad = await refund({ ...input, allowOverRefunding: true });
  assert.deepEqual(bad.userErrors[0]?.field, ["input", "allowOverRefunding"]);
  assert.equal(await committed(), before);
  const key = randomUUID();
  const made = await refund(input, key);
  assert.deepEqual(made.userErrors, []);
  assert.ok(made.refund);
  assert.deepEqual(made.refund.refundLineItems.nodes, [{ restockType: "CANCEL" }]);
  assert.deepEqual(await readBack(orderId, made.refund), [made.refund]);
  assert.equal(await committed(), before - 1);
  assert.deepEqual(await refund(input, key), made);
  assert.equal(await committed(), before - 1);
});

test("gift-only replay finds its own refund after another tender is refunded", async () => {
  const { shop, app, stripe } = world;
  const code = "PAYBACKTEST00001";
  await world.db.transaction((tx) => issueGiftCard(tx, shop.orgId, {
    initialMinor: 500, currency: "CAD", codeSha256: codeHash(code), lastCharacters: "0001", expiresAt: null, note: null,
  }, "test", randomUUID()));
  const { cart } = await writeCart(shop.ctx, {
    kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [code] },
  });
  assert.ok(cart);
  const started = await app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
  assert.ok([200, 303].includes(started.status));
  const session = stripe.last();
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 1000, paymentIntent: "pi_refund_gift",
  }));
  assert.equal((await deliver(app, shop.orgId, event)).status, 200);
  const [order] = (await world.t.pool.query(
    "select legacy_id from base.cm__orders where org_id=$1 and stripe_payment_intent_id=$2", [shop.orgId, "pi_refund_gift"],
  )).rows;
  const orderId = `gid://shopify/Order/${order.legacy_id}`;
  const tx = (gateway: string, amount: string) => ({ orderId, amount, gateway, kind: "REFUND" });
  const key = randomUUID();
  const firstInput = { orderId, transactions: [tx("gift_card", "2.00")] };
  const first = await refund(firstInput, key);
  assert.ok(first.refund, JSON.stringify(first.userErrors));
  const second = await refund({ orderId, transactions: [tx("gift_card", "3.00"), tx("stripe", "1.00")] });
  assert.ok(second.refund, JSON.stringify(second.userErrors));
  assert.deepEqual(await refund(firstInput, key), first);
  assert.equal(second.refund.totalRefundedSet.shopMoney.amount, "4.0");
  assert.deepEqual(second.refund.transactions.nodes.map(t => t.gateway).sort(), ["gift_card", "stripe"]);
  assert.deepEqual(await readBack(orderId, first.refund), [first.refund, second.refund]);
  await readBack(orderId, second.refund);
  assert.deepEqual(await world.violations(), []);
});

test("store credit replay returns the requested credit and preserves the balance", async () => {
  const { db, shop, app, stripe } = world;
  const orgId = shop.orgId;
  const email = "credit-refund@example.test";
  const { id } = await world.ok("POST", "/customers", { email }, 201);
  const clientId = randomUUID();
  await db.insert(customerAccountClients).values({ orgId, id: randomUUID(), clientId, redirectUris: ["https://example.test/callback"] });
  const { accessToken } = await db.transaction((tx) => issueTokens(tx, orgId, id, clientId, new Date(), "openid email customer-account-api:full"));
  await world.ok("POST", `/customers/${id}/store-credit/credit`, { creditAmount: { amount: "15.00", currencyCode: "CAD" } });
  const { cart } = await writeCart({ ...shop.ctx, country: "CA" }, { kind: "create", input: {
    lines: [{ merchandiseId: shop.B.gid, quantity: 1 }],
    buyerIdentity: { email, countryCode: "CA", customerAccessToken: accessToken,
      deliveryAddressPreferences: [{ deliveryAddress: { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }] },
  } });
  assert.ok(cart);
  await db.update(carts).set({ useStoreCredit: true }).where(and(eq(carts.orgId, orgId), eq(carts.id, cart.cart.id)));
  const review = await app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
  assert.equal(review.status, 200);
  const reviewHtml = await review.text();
  const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
  const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
  const result = await app.request(action, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
    body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
  });
  assert.equal(result.status, 303);
  const [order] = await db.select({ legacyId: orders.legacyId }).from(orders)
    .innerJoin(checkouts, and(eq(checkouts.orgId, orders.orgId), eq(checkouts.id, orders.checkoutId)))
    .where(and(eq(orders.orgId, orgId), eq(checkouts.cartId, cart.cart.id)));
  const orderId = `gid://shopify/Order/${order.legacyId}`;
  const input = (amount: string) => ({ orderId, transactions: [{ orderId, amount, gateway: "store_credit", kind: "REFUND" }] });
  const key = randomUUID();
  const before = stripe.refundCalls.length;
  const first = await refund(input("2.00"), key);
  assert.ok(first.refund, JSON.stringify(first.userErrors));
  const second = await refund(input("3.00"));
  assert.ok(second.refund, JSON.stringify(second.userErrors));
  assert.deepEqual(await refund(input("2.00"), key), first);
  assert.deepEqual(await readBack(orderId, first.refund), [first.refund, second.refund]);
  assert.equal(await availableStoreCreditMinor(db, orgId, id, "CAD"), 500n);
  assert.equal(stripe.refundCalls.length, before);
});
