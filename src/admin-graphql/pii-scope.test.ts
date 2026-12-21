// The Admin GraphQL personal-data guard hides what identifies a customer from an agent key without customer_pii, and nothing else: the shop's own contact data,
// its locations' addresses and a carrier's name are not customers' data.
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

type Json = Record<string, any>;
const TOKEN = "agql-pii-token";

describe("Admin GraphQL personal data guard", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let owner: string; let agent: string;
  let restoreLog: () => void;
  let orderGid: string;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("agqlpii");
    shop = await seedShop(t.db, { stockA: 5 });
    const stripe = new FakeStripe();
    const ownerKey = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Owner" });
    owner = ownerKey.key;
    agent = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Bot", onBehalfOf: ownerKey.id })).key;
    app = await createApp(t.db, fakeDeps(stripe), {
      admin: adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: shop.orgId }),
      outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
      events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
    });
    const started = await beginCheckout(app as never, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "ada@example.com");
    assert.equal((await deliver(app as never, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), paymentIntent: "pi_pii_scope", email: "ada@example.com",
    })))).status, 200);
    const admin = (method: string, path: string, body: unknown) => app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${owner}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await admin("PATCH", "/shop", { email: "owner@maple.example", contactEmail: "help@maple.example", address: { address1: "1 Main St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" } })).status, 200);
    await t.pool.query("update base.cm__locations set address = $2::jsonb where org_id = $1", [shop.orgId, JSON.stringify({ address1: "9 Dock Rd", city: "Hamilton", countryCode: "CA", zip: "L8P 1A1" })]);
    const [order] = (await t.pool.query("select number, legacy_id from base.cm__orders where org_id = $1", [shop.orgId])).rows;
    assert.equal((await admin("POST", `/orders/${order.number}/fulfillments`, { trackingCompany: "Canada Post", trackingNumber: "CP9" })).status, 201);
    orderGid = `gid://shopify/Order/${order.legacy_id}`;
  });
  after(async () => { restoreLog(); await t.drop(); });

  const gql = async (key: string, query: string, variables: Json = {}): Promise<Json> => {
    const res = await app.request(`/admin/api/${API_VERSION}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": key }, body: JSON.stringify({ query, variables }) });
    return await res.json() as Json;
  };
  const SHOP_DATA = `{ shop { email contactEmail billingAddress { address1 city zip } } locations(first: 5) { nodes { address { address1 city zip formatted } } } }`;
  const ORDER = `query($id: ID!) { order(id: $id) { email shippingAddress { address1 city } fulfillments(first: 5) { trackingInfo { company number } } } }`;

  test("the shop's own email and address, a location's address and a carrier's name reach an agent key without customer_pii", async () => {
    const bot = await gql(agent, SHOP_DATA);
    assert.equal(bot.errors, undefined, JSON.stringify(bot.errors));
    assert.deepEqual([bot.data.shop.email, bot.data.shop.contactEmail], ["owner@maple.example", "help@maple.example"]);
    assert.equal(bot.data.shop.billingAddress.address1, "1 Main St");
    assert.deepEqual([bot.data.locations.nodes[0].address.address1, bot.data.locations.nodes[0].address.city], ["9 Dock Rd", "Hamilton"]);
    const order = await gql(agent, ORDER, { id: orderGid });
    assert.equal(order.errors, undefined, JSON.stringify(order.errors));
    assert.deepEqual(order.data.order.fulfillments[0].trackingInfo[0], { company: "Canada Post", number: "CP9" });
  });

  test("an order's custom attributes and its lines' are the buyer's words: hidden from the agent, read by the owner (CORRECT2)", async () => {
    // Checkout copies them from the cart and the order never changes them, so the immutable-column triggers are off for this one write.
    const planter = await t.pool.connect();
    try {
      await planter.query("set session_replication_role = replica");
      await planter.query("update base.cm__orders set attributes = $2::jsonb where org_id = $1", [shop.orgId, JSON.stringify([{ key: "gift_message", value: "Happy birthday Ada" }])]);
      await planter.query("update base.cm__order_lines set attributes = $2::jsonb where org_id = $1", [shop.orgId, JSON.stringify([{ key: "engraving", value: "for Ada with love" }])]);
      await planter.query("reset session_replication_role");
    } finally { planter.release(); }
    const query = `query($id: ID!) { order(id: $id) { customAttributes { key value } lineItems(first: 5) { nodes { customAttributes { key value } } } } }`;
    const bot = await gql(agent, query, { id: orderGid });
    assert.equal(bot.errors, undefined, JSON.stringify(bot.errors));
    assert.deepEqual(bot.data.order.customAttributes, []);
    assert.deepEqual(bot.data.order.lineItems.nodes.map((n: Json) => n.customAttributes), [[]]);
    const person = await gql(owner, query, { id: orderGid });
    assert.deepEqual(person.data.order.customAttributes, [{ key: "gift_message", value: "Happy birthday Ada" }]);
    assert.deepEqual(person.data.order.lineItems.nodes.map((n: Json) => n.customAttributes), [[{ key: "engraving", value: "for Ada with love" }]]);
  });

  test("a subscription contract's custom attributes (db/0789) are the buyer's words too: hidden from the agent, read by the owner", async () => {
    const [{ customer_id: customerId }] = (await t.pool.query("select customer_id from base.cm__orders where org_id = $1", [shop.orgId])).rows;
    const route = await registerBillingRoute(t.db, shop.orgId);
    await t.pool.query(`insert into base.cm__subscription_contracts (org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id, billing_interval,
      billing_interval_count, delivery_interval, delivery_interval_count, lines, custom_attributes, payment_provider, provider_account_id, merchant_account_id) values ($1, gen_random_uuid(), 7501, $2, 'active', 'CAD', 'sub_pii_scope',
      'MONTH', 1, 'MONTH', 1, '[]'::jsonb, $3::jsonb, 'stripe', $4, $5)`, [shop.orgId, customerId, JSON.stringify([{ key: "gift_message", value: "Happy birthday Ada" }]), route.providerAccountId, route.merchantAccountId]);
    const query = `{ subscriptionContract(id: "gid://shopify/SubscriptionContract/7501") { customAttributes { key value } } }`;
    const bot = await gql(agent, query);
    assert.equal(bot.errors, undefined, JSON.stringify(bot.errors));
    assert.deepEqual(bot.data.subscriptionContract.customAttributes, []);
    const person = await gql(owner, query);
    assert.deepEqual(person.data.subscriptionContract.customAttributes, [{ key: "gift_message", value: "Happy birthday Ada" }]);
  });

  test("a customer's email and address are still hidden from the agent, and the owner sees them", async () => {
    const bot = await gql(agent, ORDER, { id: orderGid });
    assert.equal(bot.data.order.email, null);
    assert.equal(bot.data.order.shippingAddress, null);
    const person = await gql(owner, ORDER, { id: orderGid });
    assert.equal(person.data.order.email, "ada@example.com");
  });
});
