import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, fakeDeps, FakeStripe, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase, type Shop } from "../checkout/test-support.ts";
import { requestData, redactCustomer } from "../customer/privacy.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { carts, checkouts, customers, orders, shops } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { cartGid } from "./cart.ts";

describe("Storefront cart billing addresses", () => {
  let db: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let api: Awaited<ReturnType<typeof createApp>>;
  const deps = fakeDeps(new FakeStripe());
  const billing = {
    firstName: "Bill", lastName: "Buyer", company: "Paper Co", address1: "92 Billing Road",
    address2: "Unit 4", city: "Seattle", province: "WA", country: "United States", zip: "98101", phone: "+12065550101",
  };
  const shipping = { address1: "1 Main St", city: "Toronto", countryCode: "CA", provinceCode: "ON", zip: "M5V 1A1" };
  const email = "shopper@example.com";
  const query = `mutation($id: ID!, $address: MailingAddressInput) {
    result: cartBillingAddressUpdate(cartId: $id, billingAddress: $address) {
      cart { id buyerIdentity { email } delivery { addresses { id address { ... on CartDeliveryAddress { address1 countryCode } } } } }
      userErrors { code field message } warnings { code }
    }
  }`;
  async function request(id: string, address: object | null, token = "billing-test", document = query) {
    const response = await api.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": token },
      body: JSON.stringify({ query: document, variables: { id, address } }),
    });
    const body = await response.json() as { data: { result: any }; errors?: unknown };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }
  const make = (anonymous = false) => newCart(shop, [{ variant: shop.B, quantity: 1 }], [], anonymous ? undefined : email, shipping);
  const saved = async (id: string) => (await db.db.select().from(carts).where(and(eq(carts.orgId, shop.orgId), eq(carts.id, id))))[0];
  before(async () => {
    db = await testDatabase("cart_billing");
    shop = await seedShop(db.db);
    const other = await seedShop(db.db);
    for (const [s, token] of [[shop, "billing-test"], [other, "billing-other"]] as const) {
      await db.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, s.orgId));
    }
    api = await createApp(db.db, deps);
  });
  after(() => db.drop());

  test("billing belongs to the secret cart and never changes or appears in its delivery address", async () => {
    const cart = await make();
    const id = cartGid(cart);
    const before = await saved(cart.id);
    for (const denied of [await request(id.split("?")[0], billing), await request(id + "x", billing), await request(id, billing, "billing-other")]) {
      assert.equal(denied.cart, null);
      assert.deepEqual(denied.userErrors[0].field, ["cartId"]);
    }
    assert.deepEqual(await saved(cart.id), before);
    const result = await request(id, billing);
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual(result.warnings, []);
    assert.doesNotMatch(JSON.stringify(result), /Billing Road|Seattle|Bill Buyer/);
    assert.equal(result.cart.delivery.addresses[0].address.address1, shipping.address1);
    const row = await saved(cart.id);
    assert.equal(row.billingAddress?.countryCode, "US");
    assert.equal(row.billingAddress?.company, "Paper Co");
    assert.deepEqual(row.deliveryAddress, before.deliveryAddress);
    assert.equal(row.deliveryAddressId, before.deliveryAddressId);
    assert.equal(row.currency, before.currency);
    assert.deepEqual(row.selectedDeliveryOptions, before.selectedDeliveryOptions);
    for (const [field, value] of [["phone", "bad"], ["country", "ZZ"], ["city", "<script>"], ["address2", "a\u0000b"], ["zip", "x".repeat(256)]]) {
      const rejected = await request(id, { ...billing, [field]: value });
      assert.deepEqual(rejected.userErrors[0].field, ["billingAddress", field]);
      assert.equal(rejected.cart, null);
    }
    assert.deepEqual(await saved(cart.id), row);
    assert.deepEqual((await request(id, null)).userErrors, []);
    assert.equal((await saved(cart.id)).billingAddress, null);
    await request(id, billing);
    await request(id, null, "billing-test", "mutation($id: ID!){ result: cartRemovePersonalData(cartId: $id) { cart { id } } }");
    assert.equal((await saved(cart.id)).billingAddress, null);
  });

  test("customer export includes cart billing and erasure clears it", async () => {
    const { orgId } = shop;
    const customerId = randomUUIDv7();
    const owner = "billing-privacy@example.com";
    const actor = { by: "fixture", reason: null };
    await db.db.insert(customers).values({ orgId, id: customerId, legacyId: 9201n, email: owner });
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], [], owner);
    assert.deepEqual((await request(cartGid(cart), billing)).userErrors, []);
    const data = await withTx(db.db, tx => requestData(tx, orgId, customerId, actor, new Date()));
    assert.equal(data.carts.length, 1);
    assert.equal(data.carts[0].billingAddress?.address1, billing.address1);
    await withTx(db.db, tx => redactCustomer(tx, orgId, customerId, actor, false, new Date()));
    assert.equal((await saved(cart.id)).billingAddress, null);
  });

  test("a new cart identity cannot inherit the previous or anonymous buyer's billing address", async () => {
    for (const anonymous of [false, true]) {
      const cart = await make(anonymous);
      const id = cartGid(cart);
      assert.deepEqual((await request(id, billing)).userErrors, []);
      assert.equal((await saved(cart.id)).billingAddress?.address1, billing.address1);
      const update = await request(id, null, "billing-test", `mutation($id: ID!) {
        result: cartBuyerIdentityUpdate(cartId: $id, buyerIdentity: {email: "new@example.com"}) { cart { id } userErrors { message } }
      }`);
      assert.deepEqual(update.userErrors, []);
      assert.equal((await saved(cart.id)).billingAddress, null);
    }
  });

  for (const mode of ["fallback", "provider", "stale", "different buyer", "anonymous"] as const) {
    test(`order billing respects the paid session and cart revision (${mode})`, async () => {
      const cart = await make(mode === "anonymous");
      const id = cartGid(cart);
      assert.deepEqual((await request(id, billing)).userErrors, []);
      const { orgId } = shop;
      const app = testApp(db.db, deps);
      const response = await withOrg(orgId, () => app.request(`/checkout/${cart.token}?key=${cart.key}`));
      assert.ok([200, 303].includes(response.status), String(response.status));
      const [checkout] = await db.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cart.id)));
      if (mode === "stale") assert.deepEqual((await request(id, { ...billing, address1: "New Address" })).userErrors, []);
      const session = sessionObject({
        orgId, checkoutId: checkout.id, sessionId: checkout.stripeSessionId!, paymentIntent: "pi_" + cart.token,
        amountTotal: 1500, email: mode === "different buyer" ? "other@example.com" : email,
      });
      const payload = mode === "provider" ? session : { ...session, customer_details: { ...session.customer_details, address: null } };
      const event = stripeEvent("checkout.session.completed", payload);
      for (let i = 0; i < 2; i++) assert.equal((await deliver(app, orgId, event)).status, 200);
      const rows = await db.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkout.id)));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].shippingAddress?.city, "Toronto");
      if (mode === "fallback") {
        assert.equal(rows[0].billingAddress?.address1, billing.address1);
        assert.equal(rows[0].billingAddress?.company, billing.company);
      } else if (mode === "provider") assert.equal(rows[0].billingAddress?.address1, "1 Main St");
      else assert.equal(rows[0].billingAddress, null);
      assert.equal((await request(id, null)).cart, null);
    });
  }
});
