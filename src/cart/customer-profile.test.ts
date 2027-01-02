// Storefront Cart.buyerIdentity.customer returns the verified customer's real tags, numberOfOrders,
// defaultAddress, addresses, and orders — strictly scoped to orgId + verifiedCustomerId.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import type { CustomerDeps } from "../customer/config.ts";
import { sha256 } from "../customer/crypto.ts";
import { Mailbox, REDIRECT, SECRET, newClient, signIn } from "../customer/test-support.ts";
import type { Client, Clock, CustomerTestApp, Tokens } from "../customer/test-support.ts";
import { customerAddresses, customers, orderLines, orders, products, shops } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { gid } from "../format.ts";
import { API_VERSION } from "../http/api-version.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

const TOKEN_A = "storefront-token-cart-customer-profile-a";
const TOKEN_B = "storefront-token-cart-customer-profile-b";

const CART_CUSTOMER_QUERY = `
  query CartCustomer($id: ID!, $orderQuery: String) {
    cart(id: $id) {
      id
      buyerIdentity {
        email
        customer {
          id
          email
          firstName
          lastName
          tags
          numberOfOrders
          defaultAddress {
            id
            address1
            city
            provinceCode
            countryCodeV2
            zip
            formatted(withName: true)
          }
          addresses(first: 10) {
            nodes {
              id
              address1
              city
              countryCodeV2
            }
            pageInfo { hasNextPage hasPreviousPage }
          }
          orders(first: 10, sortKey: PROCESSED_AT, reverse: true, query: $orderQuery) {
            totalCount
            nodes {
              id
              name
              orderNumber
              statusUrl
              currencyCode
              financialStatus
              fulfillmentStatus
              totalPrice { amount currencyCode }
              currentTotalPrice { amount currencyCode }
              subtotalPrice { amount currencyCode }
              totalShippingPrice { amount currencyCode }
              totalTax { amount currencyCode }
              totalRefunded { amount currencyCode }
              shippingAddress { city countryCodeV2 }
              lineItems(first: 5) {
                nodes {
                  title
                  quantity
                  currentQuantity
                  originalTotalPrice { amount currencyCode }
                  discountedTotalPrice { amount currencyCode }
                  variant { id sku }
                }
              }
            }
          }
        }
      }
    }
  }
`;

describe("Cart.buyerIdentity.customer real profile fields (tags, numberOfOrders, addresses, orders)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shopA: Shop;
  let shopB: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  let clock: Clock;
  let mailbox: Mailbox;
  let oauthCtx: CustomerTestApp;
  let clientA: Client;
  let clientB: Client;
  let ada: typeof customers.$inferSelect;
  let bob: typeof customers.$inferSelect;
  let adaTokens: Tokens;
  let bobTokens: Tokens;
  let restoreLog: () => void;

  const gql = async <T>(query: string, variables: Record<string, unknown>, token = TOKEN_A): Promise<T> => {
    const res = await app.request(`/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { data?: T; errors?: unknown[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data as T;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("cart_cust_prof");
    shopA = await seedShop(t.db, { stockA: 10 });
    shopB = await seedShop(t.db, { stockA: 10 });
    await t.db.update(shops).set({ storefrontTokenSha256: sha256(TOKEN_A) }).where(eq(shops.orgId, shopA.orgId));
    await t.db.update(shops).set({ storefrontTokenSha256: sha256(TOKEN_B) }).where(eq(shops.orgId, shopB.orgId));

    clock = { now: Date.now() };
    mailbox = new Mailbox();
    const email: EmailDeps = {
      from: "Test Shop <shop@archway.test>",
      transport: mailbox,
      allowedRecipients: null,
      publicUrl: "http://archway.test",
      statusLinkSecret: SECRET,
    };
    const customerDeps: CustomerDeps = {
      secret: SECRET,
      problem: undefined,
      email,
      publicUrl: "http://archway.test",
      storefrontUrl: "http://store.test",
      now: () => new Date(clock.now),
    };
    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: adminDepsFromEnv({}),
      outbox: outboxDepsFromEnv({}),
      email,
      customer: customerDeps,
    });
    oauthCtx = { app, clock, mailbox, deps: customerDeps };
    clientA = await newClient(t.db, shopA.orgId, [REDIRECT]);
    clientB = await newClient(t.db, shopB.orgId, [REDIRECT]);

    adaTokens = (await signIn(oauthCtx, clientA, "ada@example.com")).tokens;
    bobTokens = (await signIn(oauthCtx, clientA, "bob@example.com")).tokens;
    await signIn(oauthCtx, clientB, "ada@example.com");

    const [adaRow] = await t.db.update(customers)
      .set({ firstName: "Ada", lastName: "Lovelace", tags: ["vip", "wholesale"] })
      .where(and(eq(customers.orgId, shopA.orgId), eq(customers.email, "ada@example.com")))
      .returning();
    ada = adaRow;

    const [bobRow] = await t.db.update(customers)
      .set({ firstName: "Bob", lastName: "Builder", tags: ["other"] })
      .where(and(eq(customers.orgId, shopA.orgId), eq(customers.email, "bob@example.com")))
      .returning();
    bob = bobRow;

    const [adaShopB] = await t.db.select().from(customers)
      .where(and(eq(customers.orgId, shopB.orgId), eq(customers.email, "ada@example.com")));

    // Saved addresses: 2 for Ada (one default), 1 for Bob (same shop), 1 for Ada in Shop B
    await t.db.insert(customerAddresses).values([
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 4001n, customerId: ada.id,
        firstName: "Ada", lastName: "Lovelace", address1: "100 Main St", city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A1",
        isDefault: true, createdAt: new Date("2025-01-01T00:00:00Z"),
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 4002n, customerId: ada.id,
        firstName: "Ada", lastName: "Lovelace", address1: "200 Office Blvd", city: "Ottawa", zoneCode: "ON", countryCode: "CA", zip: "K1P 1A1",
        isDefault: false, createdAt: new Date("2025-01-02T00:00:00Z"),
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 4003n, customerId: bob.id,
        firstName: "Bob", lastName: "Builder", address1: "999 Private Rd", city: "Montreal", zoneCode: "QC", countryCode: "CA", zip: "H1A 1A1",
        isDefault: true,
      },
      {
        orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 4004n, customerId: adaShopB.id,
        firstName: "Ada", lastName: "Lovelace", address1: "777 Other Shop Ln", city: "Vancouver", zoneCode: "BC", countryCode: "CA", zip: "V6B 1A1",
        isDefault: true,
      },
    ]);

    // Orders: 2 for Ada (1 paid/fulfilled, 1 partially refunded/unfulfilled), 1 for Bob, 1 for Shop B
    const [prodA] = await t.db.select({ id: products.id }).from(products).where(eq(products.orgId, shopA.orgId)).limit(1);
    const order1Id = randomUUIDv7();
    const order2Id = randomUUIDv7();
    await t.db.insert(orders).values([
      {
        orgId: shopA.orgId, id: order1Id, legacyId: 5001n, number: 1001, customerId: ada.id, email: ada.email,
        currency: "CAD", subtotalMinor: 2000n, discountMinor: 200n, shippingMinor: 500n, taxMinor: 230n, totalMinor: 2530n,
        stripeAmountTotalMinor: 2530n, stripeCheckoutSessionId: "cs_test_ada_1001", capturedMinor: 2530n, refundedMinor: 0n,
        financialStatus: "paid", fulfillmentStatus: "fulfilled",
        shippingAddress: {
          name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null,
          address1: "100 Main St", address2: null, city: "Toronto", province: "ON", provinceCode: "ON",
          zip: "M5V 1A1", country: "Canada", countryCode: "CA", phone: null,
        },
        placedAt: new Date("2025-02-01T10:00:00Z"),
      },
      {
        orgId: shopA.orgId, id: order2Id, legacyId: 5002n, number: 1002, customerId: ada.id, email: ada.email,
        currency: "CAD", subtotalMinor: 1000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 100n, totalMinor: 1100n,
        stripeAmountTotalMinor: 1100n, stripeCheckoutSessionId: "cs_test_ada_1002", capturedMinor: 1100n, refundedMinor: 300n,
        financialStatus: "partially_refunded", fulfillmentStatus: "unfulfilled",
        placedAt: new Date("2025-03-01T10:00:00Z"),
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), legacyId: 5003n, number: 1003, customerId: bob.id, email: bob.email,
        currency: "CAD", subtotalMinor: 5000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 5000n,
        stripeAmountTotalMinor: 5000n, stripeCheckoutSessionId: "cs_test_bob_1003", capturedMinor: 5000n,
        financialStatus: "paid", fulfillmentStatus: "unfulfilled",
        placedAt: new Date("2025-03-05T10:00:00Z"),
      },
      {
        orgId: shopB.orgId, id: randomUUIDv7(), legacyId: 5004n, number: 2001, customerId: adaShopB.id, email: adaShopB.email,
        currency: "CAD", subtotalMinor: 9000n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: 9000n,
        stripeAmountTotalMinor: 9000n, stripeCheckoutSessionId: "cs_test_shopb_2001", capturedMinor: 9000n,
        financialStatus: "paid", fulfillmentStatus: "fulfilled",
        placedAt: new Date("2025-03-06T10:00:00Z"),
      },
    ]);

    await t.db.insert(orderLines).values([
      {
        orgId: shopA.orgId, id: randomUUIDv7(), orderId: order1Id,
        variantId: shopA.A.id, productId: prodA.id, productTitle: "Tee", variantTitle: "Small",
        sku: "TEE-S", quantity: 1, unitPriceMinor: 2000n, discountMinor: 200n, taxMinor: 230n,
      },
      {
        orgId: shopA.orgId, id: randomUUIDv7(), orderId: order2Id,
        variantId: shopA.B.id, productId: prodA.id, productTitle: "Tee", variantTitle: "Large",
        sku: "TEE-L", quantity: 1, unitPriceMinor: 1000n, discountMinor: 0n, taxMinor: 100n,
      },
    ]);
  });

  after(async () => {
    restoreLog();
    await t.drop();
  });

  test("verified customer cart returns real tags, numberOfOrders, defaultAddress, addresses, and orders scoped to org + customer", async () => {
    const created = (await gql<{ cartCreate: { cart: { id: string } } }>(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } userErrors { message } } }`,
      { input: { lines: [{ merchandiseId: shopA.B.gid, quantity: 1 }], buyerIdentity: { customerAccessToken: adaTokens.access_token } } },
    )).cartCreate;

    const data = await gql<{ cart: { buyerIdentity: { customer: any } } }>(CART_CUSTOMER_QUERY, { id: created.cart.id });
    const c = data.cart.buyerIdentity.customer;
    assert.ok(c);
    assert.equal(c.id, gid("Customer", ada.legacyId));
    assert.deepEqual(c.tags, ["vip", "wholesale"]);
    assert.equal(c.numberOfOrders, "2");

    // Default address is strictly Ada's isDefault=true address
    assert.equal(c.defaultAddress.id, gid("MailingAddress", 4001n));
    assert.equal(c.defaultAddress.address1, "100 Main St");
    assert.equal(c.defaultAddress.city, "Toronto");
    assert.equal(c.defaultAddress.countryCodeV2, "CA");
    assert.ok(c.defaultAddress.formatted.includes("Ada Lovelace"));

    // All addresses: strictly Ada's 2 addresses (neither Bob's nor Shop B's)
    assert.deepEqual(
      c.addresses.nodes.map((a: any) => a.address1),
      ["100 Main St", "200 Office Blvd"],
    );

    // Orders sorted by PROCESSED_AT DESC: #1002 first, #1001 second (neither Bob's #1003 nor Shop B's #2001)
    assert.equal(c.orders.totalCount, "2");
    assert.deepEqual(c.orders.nodes.map((o: any) => o.name), ["#1002", "#1001"]);

    const o2 = c.orders.nodes[0];
    assert.equal(o2.id, gid("Order", 5002n));
    assert.ok(o2.statusUrl.endsWith("/account/orders/1002"), `expected statusUrl to use order number, got ${o2.statusUrl}`);
    assert.equal(o2.financialStatus, "PARTIALLY_REFUNDED");
    assert.equal(o2.fulfillmentStatus, "UNFULFILLED");
    assert.deepEqual(o2.totalPrice, { amount: "11.0", currencyCode: "CAD" });
    assert.deepEqual(o2.currentTotalPrice, { amount: "8.0", currencyCode: "CAD" });
    assert.deepEqual(o2.totalRefunded, { amount: "3.0", currencyCode: "CAD" });

    const o1 = c.orders.nodes[1];
    assert.equal(o1.id, gid("Order", 5001n));
    assert.ok(o1.statusUrl.endsWith("/account/orders/1001"), `expected statusUrl to use order number, got ${o1.statusUrl}`);
    assert.equal(o1.financialStatus, "PAID");
    assert.equal(o1.fulfillmentStatus, "FULFILLED");
    assert.deepEqual(o1.subtotalPrice, { amount: "18.0", currencyCode: "CAD" });
    assert.deepEqual(o1.totalShippingPrice, { amount: "5.0", currencyCode: "CAD" });
    assert.deepEqual(o1.totalTax, { amount: "2.3", currencyCode: "CAD" });
    assert.deepEqual(o1.shippingAddress, { city: "Toronto", countryCodeV2: "CA" });
    assert.equal(o1.lineItems.nodes.length, 1);
    assert.equal(o1.lineItems.nodes[0].title, "Tee");
    assert.deepEqual(o1.lineItems.nodes[0].originalTotalPrice, { amount: "20.0", currencyCode: "CAD" });
    assert.deepEqual(o1.lineItems.nodes[0].discountedTotalPrice, { amount: "18.0", currencyCode: "CAD" });
    assert.equal(o1.lineItems.nodes[0].variant.id, shopA.A.gid);

    // Order query filter narrows to paid orders only
    const paidOnly = await gql<{ cart: { buyerIdentity: { customer: any } } }>(
      CART_CUSTOMER_QUERY,
      { id: created.cart.id, orderQuery: "financial_status:paid" },
    );
    assert.equal(paidOnly.cart.buyerIdentity.customer.orders.totalCount, "1");
    assert.deepEqual(paidOnly.cart.buyerIdentity.customer.orders.nodes.map((o: any) => o.name), ["#1001"]);
  });

  test("another verified customer sees only their own profile/addresses/orders, and unverified guests see customer: null", async () => {
    const bobCart = (await gql<{ cartCreate: { cart: { id: string } } }>(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } } }`,
      { input: { buyerIdentity: { customerAccessToken: bobTokens.access_token } } },
    )).cartCreate.cart.id;

    const bobData = await gql<{ cart: { buyerIdentity: { customer: any } } }>(CART_CUSTOMER_QUERY, { id: bobCart });
    const c = bobData.cart.buyerIdentity.customer;
    assert.deepEqual(c.tags, ["other"]);
    assert.equal(c.numberOfOrders, "1");
    assert.deepEqual(c.addresses.nodes.map((a: any) => a.address1), ["999 Private Rd"]);
    assert.deepEqual(c.orders.nodes.map((o: any) => o.name), ["#1003"]);

    // Guest typing Ada's email gets customer: null
    const guestCart = (await gql<{ cartCreate: { cart: { id: string } } }>(
      `mutation($input: CartInput!) { cartCreate(input: $input) { cart { id } } }`,
      { input: { buyerIdentity: { email: "ada@example.com" } } },
    )).cartCreate.cart.id;
    const guestData = await gql<{ cart: { buyerIdentity: { email: string; customer: any } } }>(CART_CUSTOMER_QUERY, { id: guestCart });
    assert.equal(guestData.cart.buyerIdentity.email, "ada@example.com");
    assert.equal(guestData.cart.buyerIdentity.customer, null);
  });
});
