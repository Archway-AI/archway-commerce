// What a signed-in customer sees and changes through the Customer Account API: the customer, their orders and one order, saved
// addresses, their name and marketing consent; the order status page; and privacy requests. Orders come from signed Stripe events
// through the real webhook route, so the rows are the ones production writes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, beginCheckout, chargeObject, deliver, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { customerAccountClients, inventoryLevels, customerAddresses, customerConsents, customers, events, fulfillmentLines, fulfillments, giftCards, locations, orderLines, orders, outbox, paymentAccounts, paymentMerchantAccounts, paymentTransactions, serverEventDeliveries } from "../db/schema.ts";
import { graphql } from "graphql";
import { customerAccountSchema, fieldResolver } from "./graphql.ts";
import { dispatchServerEvents } from "../serverevents/dispatch.ts";
import { ga4Adapter, metaAdapter } from "../serverevents/adapters.ts";
import type { ProviderRequest } from "../serverevents/port.ts";
import { purchaseEventId } from "../../packages/pixel/src/ids.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp, createShopApp, opsDepsFromEnv } from "../server.ts";
import { randomUUIDv7 } from "node:crypto";
import { shopNumber } from "./clients.ts";
import { ADMIN_TOKEN, customerApp, newClient, query, signIn } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";
import { seedKey } from "../governance/test-support.ts";

type Json = Record<string, any>;

describe("customer account", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let c: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  let seq = 0;

  /** Puts one paid order in the database the way production does. */
  async function place(email: string, o: { paid?: boolean; quantity?: number } = {}) {
    const i = ++seq;
    const started = await beginCheckout(c.app, shop, stripe, [{ variant: shop.B, quantity: o.quantity ?? 1 }], [], email);
    const pi = `pi_test_acct_${i}`;
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor),
      paymentStatus: o.paid === false ? "unpaid" : "paid", email, paymentIntent: pi,
    }));
    assert.equal((await deliver(c.app, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    return { order, pi };
  }
  const admin = (path: string, body: Json = {}, method = "POST") =>
    c.app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("acct");
    shop = await seedShop(t.db, { stockA: 5 });
    await seedKey(t.db, shop.orgId, ADMIN_TOKEN);
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.orgId, shop.orgId));
    stripe = new FakeStripe();
    c = customerApp(t.db, stripe);
    client = await newClient(t.db, shop.orgId);
  });
  after(async () => {
    restoreLog();
    await t.drop();
  });

  const ORDERS = `query($first: Int, $after: String, $last: Int, $before: String) { customer { orders(first: $first, after: $after, last: $last, before: $before, reverse: true, sortKey: PROCESSED_AT) {
    nodes { id name number processedAt financialStatus fulfillmentStatus statusPageUrl totalPrice { amount currencyCode } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } } }`;

  describe("orders", () => {
    test("a guest's orders are the account's orders once the same email is proven, and nobody else's", async () => {
      const mine = await place("guest@example.com");
      const theirs = await place("someone.else@example.com");
      const { tokens } = await signIn(c, client, "Guest@Example.com");
      const res = await query(c, tokens.access_token, ORDERS, { first: 10 });
      assert.equal(res.status, 200);
      assert.equal(res.json.errors, undefined);
      const nodes = res.json.data.customer.orders.nodes as Json[];
      assert.deepEqual(nodes.map((n) => n.number), [mine.order.number]);
      assert.notEqual(nodes[0].number, theirs.order.number);
      assert.equal(nodes[0].financialStatus, "PAID");
      assert.equal(nodes[0].fulfillmentStatus, "UNFULFILLED");
      assert.match(nodes[0].id, /^gid:\/\/shopify\/Order\/\d+\?key=[0-9a-f]+$/);
      assert.match(nodes[0].statusPageUrl, /\/orders\/status\/[0-9a-f-]{36}\/\d+\?sig=/);
      const [verified] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "guest@example.com")));
      assert.ok(verified.emailVerifiedAt);
      const enable = (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId))).find((r) => r.topic === "customers/enable" && (r.payload as Json).email === "guest@example.com");
      assert.equal((enable!.payload as Json).linked_orders, 1);
    });

    test("order lookup and filtered history can reach orders beyond the oldest 500", async () => {
      const email = "repeat-buyer@example.com";
      const { order } = await place(email);
      await t.db.insert(orders).values(Array.from({ length: 501 }, (_, i) => ({
        ...order, id: randomUUIDv7(), checkoutId: null, stripePaymentIntentId: null,
        stripeCheckoutSessionId: `fixture-order-${i}`, legacyId: 10_000n + BigInt(i), number: 10_000 + i,
        placedAt: new Date(order.placedAt.getTime() + 1000 * (i + 1)),
      })));
      const { tokens } = await signIn(c, client, email);
      const res = await query(c, tokens.access_token, `{
        order(id: "gid://shopify/Order/10500") { number }
        customer { orders(first: 1, query: "name:#10500") { nodes { number } } }
      }`);
      assert.equal(res.json.errors, undefined);
      assert.equal(res.json.data.order?.number, 10500);
      assert.deepEqual(res.json.data.customer.orders.nodes, [{ number: 10500 }]);
    });

    test("orders page both ways with cursors, newest first", async () => {
      const email = "pages@example.com";
      const placed = [];
      for (let i = 0; i < 3; i++) placed.push((await place(email)).order.number);
      const { tokens } = await signIn(c, client, email);
      const first = (await query(c, tokens.access_token, ORDERS, { first: 2 })).json.data.customer.orders;
      assert.deepEqual(first.nodes.map((n: Json) => n.number), [placed[2], placed[1]]);
      assert.equal(first.pageInfo.hasNextPage, true);
      const next = (await query(c, tokens.access_token, ORDERS, { first: 2, after: first.pageInfo.endCursor })).json.data.customer.orders;
      assert.deepEqual(next.nodes.map((n: Json) => n.number), [placed[0]]);
      assert.equal(next.pageInfo.hasNextPage, false);
      assert.equal(next.pageInfo.hasPreviousPage, true);
      const back = (await query(c, tokens.access_token, ORDERS, { last: 2, before: next.pageInfo.startCursor })).json.data.customer.orders;
      assert.deepEqual(back.nodes.map((n: Json) => n.number), [placed[2], placed[1]]);
    });

    const ORDER = `query($id: ID!) { order(id: $id) { id name number confirmationNumber financialStatus fulfillmentStatus statusPageUrl email currencyCode
      totalPrice { amount currencyCode } subtotal { amount } totalShipping { amount } totalTax { amount } totalRefunded { amount }
      shippingAddress { firstName lastName address1 city zoneCode countryCode zip formatted formattedArea }
      lineItems(first: 50) { nodes { title variantTitle quantity price { amount } totalPrice { amount } image { url altText } } }
      fulfillments(first: 5) { nodes { status trackingInformation { company number url } fulfillmentLineItems(first: 5) { nodes { quantity lineItem { title } } } } }
      refunds { totalRefunded { amount } } transactions { kind status transactionAmount { presentmentMoney { amount currencyCode } } } } }`;

    test("order detail: lines, totals, the shipping address from Stripe's shape, fulfilment with tracking, and refunds", async () => {
      const email = "detail@example.com";
      const { order, pi } = await place(email, { quantity: 2 });
      // A fulfilment and a refund, as the order lanes will write them.
      const [line] = await t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
      const [location] = await t.db.select().from(locations).where(eq(locations.orgId, shop.orgId));
      const fulfillmentId = randomUUIDv7();
      await t.db.insert(fulfillments).values({ orgId: shop.orgId, id: fulfillmentId, orderId: order.id, locationId: location.id, status: "success", trackingCompany: "Canada Post", trackingNumber: "CP123", trackingUrl: "https://track.test/CP123" });
      await t.db.insert(fulfillmentLines).values({ orgId: shop.orgId, fulfillmentId, orderId: order.id, orderLineId: line.id, quantity: 2 });
      await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      const refundEvent = stripeEvent("charge.refunded", chargeObject({ paymentIntent: pi, amountRefunded: 500, orgId: shop.orgId, refunds: [{ id: "re_acct_1", amount: 500, created: 1_800_000_200 }] }));
      assert.equal((await deliver(c.app, shop.orgId, refundEvent)).status, 200);

      const { tokens } = await signIn(c, client, email);
      const listed = (await query(c, tokens.access_token, ORDERS, { first: 5 })).json.data.customer.orders.nodes[0];
      const res = await query(c, tokens.access_token, ORDER, { id: listed.id });
      assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
      const o = res.json.data.order;
      assert.equal(o.name, `#${order.number}`);
      assert.equal(o.currencyCode, "CAD");
      assert.equal(o.fulfillmentStatus, "FULFILLED");
      assert.equal(o.lineItems.nodes.length, 1);
      assert.equal(o.lineItems.nodes[0].quantity, 2);
      assert.equal(o.lineItems.nodes[0].price.amount, "10.0");
      assert.equal(o.lineItems.nodes[0].totalPrice.amount, "20.0");
      assert.deepEqual(o.shippingAddress, {
        firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A1",
        formatted: ["1 Main St", "Toronto, ON M5V 1A1", "Canada"], formattedArea: "Toronto, ON, Canada",
      });
      assert.deepEqual(o.fulfillments.nodes[0].trackingInformation, [{ company: "Canada Post", number: "CP123", url: "https://track.test/CP123" }]);
      assert.equal(o.fulfillments.nodes[0].fulfillmentLineItems.nodes[0].quantity, 2);
      assert.equal(o.refunds[0].totalRefunded.amount, "5.0");
      assert.equal(o.totalRefunded.amount, "5.0");
      // Next.js hands a route parameter back percent-encoded; the order still opens.
      const encoded = await query(c, tokens.access_token, "query($id: ID!) { order(id: $id) { name } }", { id: encodeURIComponent(listed.id) });
      assert.equal(encoded.json.data.order.name, `#${order.number}`);
      assert.equal(o.financialStatus, "PARTIALLY_REFUNDED");
      assert.ok(o.transactions.some((tx: Json) => tx.kind === "REFUND"));
    });

    test("OrderTransaction.type maps every payment provider to a valid OrderTransactionType enum and never UNKNOWN", async () => {
      // Dedicated org so seeding multi-provider payment accounts does not affect other checkout tests on `shop`.
      const txnShop = await seedShop(t.db, { stockA: 5 });
      const txnClient = await newClient(t.db, txnShop.orgId);
      const email = "txn-types@example.com";
      const started = await beginCheckout(c.app, txnShop, stripe, [{ variant: txnShop.B, quantity: 1 }], [], email);
      const event = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: started.checkout.id, orgId: txnShop.orgId, sessionId: started.sessionId,
        amountTotal: Number(started.checkout.totalMinor), paymentStatus: "paid", email, paymentIntent: "pi_test_txn_types",
      }));
      assert.equal((await deliver(c.app, txnShop.orgId, event)).status, 200);
      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, txnShop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));

      const giftCardId = randomUUIDv7();
      await t.db.insert(giftCards).values({
        orgId: txnShop.orgId, id: giftCardId, legacyId: 900_001n, codeSha256: "a".repeat(64),
        lastCharacters: "1234", currency: order.currency, initialMinor: 500n, balanceMinor: 400n, issuedBy: "test",
      });
      const routeProviders = ["braintree", "adyen", "nmi", "authorizenet", "paypal"] as const;
      const routes = new Map<string, { accountId: string; merchantId: string }>();
      for (const provider of routeProviders) {
        const accountId = randomUUIDv7();
        const merchantId = randomUUIDv7();
        await t.db.insert(paymentAccounts).values({
          orgId: txnShop.orgId, id: accountId, paymentProvider: provider, merchantRef: `ref_${provider}`, live: false,
        });
        await t.db.insert(paymentMerchantAccounts).values({
          orgId: txnShop.orgId, id: merchantId, paymentProvider: provider, providerAccountId: accountId, externalRef: `ext_${provider}`,
        });
        routes.set(provider, { accountId, merchantId });
      }
      const seededIds: { id: string; expectedType: string }[] = [];
      const addTxn = async (values: typeof paymentTransactions.$inferInsert, expectedType: string) => {
        await t.db.insert(paymentTransactions).values(values);
        seededIds.push({ id: `gid://shopify/OrderTransaction/${values.id}`, expectedType });
      };
      await addTxn({ orgId: txnShop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "manual", status: "succeeded", amountMinor: 100n, currency: order.currency, provider: "manual", stripeObjectId: "manual_txn_1", providerEventId: "evt_txn_manual_1" }, "MANUAL");
      await addTxn({ orgId: txnShop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "sale", status: "succeeded", amountMinor: 100n, currency: order.currency, provider: "gift_card", giftCardId, stripeObjectId: "gc_txn_1", providerEventId: "evt_txn_gc_1" }, "GIFT_CARD");
      await addTxn({ orgId: txnShop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "sale", status: "succeeded", amountMinor: 100n, currency: order.currency, provider: "store_credit", stripeObjectId: "sc_txn_1", providerEventId: "evt_txn_sc_1" }, "STORE_CREDIT");
      for (const provider of routeProviders) {
        const { accountId, merchantId } = routes.get(provider)!;
        await addTxn({
          orgId: txnShop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "sale", status: "succeeded", amountMinor: 100n, currency: order.currency,
          provider, providerAccountId: accountId, merchantAccountId: merchantId, providerObjectId: `obj_${provider}_1`, providerEventId: `evt_txn_${provider}_1`,
        }, provider === "paypal" ? "CUSTOM" : "CARD");
      }

      const { tokens } = await signIn(c, txnClient, email);
      const res = await query(c, tokens.access_token, `query($id: ID!) { order(id: $id) { transactions { id kind status type } } }`, { id: `gid://shopify/Order/${order.legacyId}` });
      assert.equal(res.status, 200);
      assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
      const txns = res.json.data.order.transactions as { id: string; kind: string; status: string; type: string }[];
      assert.ok(txns.length >= 1 + seededIds.length);
      assert.ok(txns.every((tx) => tx.type !== "UNKNOWN"), `unexpected UNKNOWN in ${JSON.stringify(txns)}`);
      // Checkout's own Stripe payment transaction maps to CARD.
      const stripeTxn = txns.find((tx) => !seededIds.some((s) => s.id === tx.id));
      assert.equal(stripeTxn?.type, "CARD");
      const byId = new Map(txns.map((tx) => [tx.id, tx.type]));
      for (const { id, expectedType } of seededIds) {
        assert.equal(byId.get(id), expectedType, `${id} should map to ${expectedType}`);
      }
    });

    const SKELETON_ORDER = `
      fragment OrderMoney on MoneyV2 { amount currencyCode }
      fragment DiscountApplication on DiscountApplication { value { __typename ... on MoneyV2 { ...OrderMoney } ... on PricingPercentageValue { percentage } } }
      fragment OrderLineItemFull on LineItem {
        id title quantity price { ...OrderMoney }
        discountAllocations { allocatedAmount { ...OrderMoney } discountApplication { ...DiscountApplication } }
        totalDiscount { ...OrderMoney } image { altText height url id width } variantTitle
      }
      fragment Order on Order {
        id name confirmationNumber statusPageUrl fulfillmentStatus processedAt fulfillments(first: 1) { nodes { status } }
        totalTax { ...OrderMoney } totalPrice { ...OrderMoney } subtotal { ...OrderMoney }
        shippingAddress { name formatted(withName: true) formattedArea }
        discountApplications(first: 100) { nodes { ...DiscountApplication } }
        lineItems(first: 100) { nodes { ...OrderLineItemFull } }
      }
      query Order($orderId: ID!, $language: LanguageCode) @inContext(language: $language) { order(id: $orderId) { ... on Order { ...Order } } }`;

    test("an order with a discount code answers Hydrogen's skeleton Order document: applications, allocations and line discounts", async () => {
      const email = "discount@example.com";
      const i = ++seq;
      const started = await beginCheckout(c.app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["SAVE10"], email);
      const event = stripeEvent("checkout.session.completed", sessionObject({
        checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(started.checkout.totalMinor), email, paymentIntent: `pi_test_acct_${i}`,
      }));
      assert.equal((await deliver(c.app, shop.orgId, event)).status, 200);
      const { tokens } = await signIn(c, client, email);
      const listed = (await query(c, tokens.access_token, ORDERS, { first: 5 })).json.data.customer.orders.nodes[0];
      const res = await query(c, tokens.access_token, SKELETON_ORDER, { orderId: listed.id, language: "EN" });
      assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
      const o = res.json.data.order;
      assert.match(o.confirmationNumber, /^[A-Z0-9]{9}$/);
      assert.equal(o.discountApplications.nodes.length, 1);
      assert.equal(o.discountApplications.nodes[0].value.__typename, "PricingPercentageValue");
      assert.equal(o.discountApplications.nodes[0].value.percentage, 10);
      const line = o.lineItems.nodes[0];
      assert.equal(line.discountAllocations.length, 1);
      assert.equal(line.discountAllocations[0].allocatedAmount.amount, "1.0");
      assert.equal(line.discountAllocations[0].discountApplication.value.percentage, 10);
      assert.equal(line.totalDiscount.amount, "1.0");
      assert.deepEqual(o.shippingAddress.formatted, ["Ada Lovelace", "1 Main St", "Toronto, ON M5V 1A1", "Canada"]);
    });

    test("orders(query:) filters by name, payment and shipping status, and a bare word matches the order name", async () => {
      const email = "search@example.com";
      const a = await place(email);
      const b = await place(email, { paid: false });
      const { tokens } = await signIn(c, client, email);
      const SEARCH = "query($q: String) { customer { orders(first: 10, query: $q) { nodes { number financialStatus } } } }";
      const numbers = async (q: string | null) => ((await query(c, tokens.access_token, SEARCH, { q })).json.data.customer.orders.nodes as Json[]).map((n) => n.number).sort();
      assert.deepEqual(await numbers(null), [a.order.number, b.order.number].sort());
      assert.deepEqual(await numbers(`name:#${a.order.number}`), [a.order.number]);
      assert.deepEqual(await numbers(`${b.order.number}`), [b.order.number]);
      assert.deepEqual(await numbers("financial_status:pending"), [b.order.number]);
      assert.deepEqual(await numbers("financial_status:paid fulfillment_status:unfulfilled"), [a.order.number]);
      assert.deepEqual(await numbers("fulfillment_status:fulfilled"), []);
      assert.deepEqual(await numbers("some_future_field:x"), [a.order.number, b.order.number].sort(), "a field this does not know is ignored");
    });

    test("another customer's order, a made-up id and a non-order id all answer null", async () => {
      const other = await place("owner@example.com");
      const { tokens } = await signIn(c, client, "snoop@example.com");
      for (const id of [`gid://shopify/Order/${other.order.legacyId}`, "gid://shopify/Order/1", "gid://shopify/Product/1", "nonsense"]) {
        const res = await query(c, tokens.access_token, "query($id: ID!) { order(id: $id) { name } }", { id });
        assert.equal(res.json.data.order, null, id);
      }
    });

    test("the customer is the token's, and a document cannot reach into another customer's data", async () => {
      await place("alice@example.com");
      const { tokens } = await signIn(c, client, "bob@example.com");
      const res = await query(c, tokens.access_token, "{ customer { emailAddress { emailAddress } orders(first: 10) { nodes { name } } } }");
      assert.equal(res.json.data.customer.emailAddress.emailAddress, "bob@example.com");
      assert.deepEqual(res.json.data.customer.orders.nodes, []);
    });

    test("an unpaid order reads PENDING, a cancelled order has a cancelledAt", async () => {
      const { order } = await place("pending@example.com", { paid: false });
      const { tokens } = await signIn(c, client, "pending@example.com");
      const doc = "query($id: ID!) { order(id: $id) { financialStatus cancelledAt } }";
      const id = `gid://shopify/Order/${order.legacyId}`;
      assert.equal((await query(c, tokens.access_token, doc, { id })).json.data.order.financialStatus, "PENDING");
      await t.db.update(orders).set({ status: "cancelled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      assert.ok((await query(c, tokens.access_token, doc, { id })).json.data.order.cancelledAt);
    });
  });

  describe("addresses and profile", () => {
    const CREATE = `mutation($address: CustomerAddressInput!, $defaultAddress: Boolean) { customerAddressCreate(address: $address, defaultAddress: $defaultAddress) {
      customerAddress { id address1 city zoneCode countryCode zip firstName phoneNumber formatted } userErrors { code field message } } }`;
    const UPDATE = `mutation($address: CustomerAddressInput, $addressId: ID!, $defaultAddress: Boolean) { customerAddressUpdate(address: $address, addressId: $addressId, defaultAddress: $defaultAddress) {
      customerAddress { id address1 city } userErrors { code field message } } }`;
    const DELETE = `mutation($addressId: ID!) { customerAddressDelete(addressId: $addressId) { deletedAddressId userErrors { code field message } } }`;
    const LIST = `{ customer { addresses(first: 30) { nodes { id address1 } } defaultAddress { id address1 } } }`;
    const home = { address1: "1 Main St", city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A1", firstName: "Ada", phoneNumber: "+14165550100" };

    test("the first address becomes the default; later ones do not unless asked; one default at a time", async () => {
      const { tokens } = await signIn(c, client, "addr1@example.com");
      const a = (await query(c, tokens.access_token, CREATE, { address: home, defaultAddress: false })).json.data.customerAddressCreate;
      assert.deepEqual(a.userErrors, []);
      assert.match(a.customerAddress.id, /^gid:\/\/shopify\/CustomerAddress\/\d+\?model_name=CustomerAddress$/);
      assert.deepEqual(a.customerAddress.formatted, ["1 Main St", "Toronto, ON M5V 1A1", "Canada"]);
      const b = (await query(c, tokens.access_token, CREATE, { address: { ...home, address1: "2 Work Ave" }, defaultAddress: false })).json.data.customerAddressCreate;
      let list = (await query(c, tokens.access_token, LIST)).json.data.customer;
      assert.equal(list.defaultAddress.id, a.customerAddress.id);
      assert.equal(list.addresses.nodes.length, 2);
      const c3 = (await query(c, tokens.access_token, CREATE, { address: { ...home, address1: "3 Cabin Rd" }, defaultAddress: true })).json.data.customerAddressCreate;
      list = (await query(c, tokens.access_token, LIST)).json.data.customer;
      assert.equal(list.defaultAddress.id, c3.customerAddress.id);
      assert.equal(list.addresses.nodes[0].id, c3.customerAddress.id, "the default reads first");
      const [{ n }] = await t.db.execute<{ n: string }>(`select count(*) n from base.cm__customer_addresses where is_default and org_id = '${shop.orgId}' and customer_id = (select id from base.cm__customers where org_id = '${shop.orgId}' and email = 'addr1@example.com')`).then((r) => r.rows as { n: string }[]);
      assert.equal(n, "1");
      // Make the second one the default by updating it.
      await query(c, tokens.access_token, UPDATE, { addressId: b.customerAddress.id, defaultAddress: true });
      assert.equal((await query(c, tokens.access_token, LIST)).json.data.customer.defaultAddress.id, b.customerAddress.id);
    });

    test("update changes only the fields sent; delete removes a non-default address; the default cannot be deleted or demoted", async () => {
      const { tokens } = await signIn(c, client, "addr2@example.com");
      const a = (await query(c, tokens.access_token, CREATE, { address: home })).json.data.customerAddressCreate.customerAddress;
      const b = (await query(c, tokens.access_token, CREATE, { address: { ...home, address1: "9 Side St" } })).json.data.customerAddressCreate.customerAddress;
      const updated = (await query(c, tokens.access_token, UPDATE, { addressId: b.id, address: { city: "Ottawa" } })).json.data.customerAddressUpdate;
      assert.deepEqual(updated.userErrors, []);
      assert.deepEqual(updated.customerAddress, { id: b.id, address1: "9 Side St", city: "Ottawa" });
      const demote = (await query(c, tokens.access_token, UPDATE, { addressId: a.id, defaultAddress: false })).json.data.customerAddressUpdate;
      assert.equal(demote.userErrors[0].code, "DEMOTING_CUSTOMER_DEFAULT_ADDRESS_NOT_ALLOWED");
      const refused = (await query(c, tokens.access_token, DELETE, { addressId: a.id })).json.data.customerAddressDelete;
      assert.equal(refused.userErrors[0].code, "DELETING_CUSTOMER_DEFAULT_ADDRESS_NOT_ALLOWED");
      const gone = (await query(c, tokens.access_token, DELETE, { addressId: b.id })).json.data.customerAddressDelete;
      assert.equal(gone.deletedAddressId, b.id);
      assert.deepEqual(gone.userErrors, []);
      assert.equal((await query(c, tokens.access_token, LIST)).json.data.customer.addresses.nodes.length, 1);
    });

    test("an address is validated the way Shopify's codes say, and a bad one saves nothing", async () => {
      const { tokens } = await signIn(c, client, "addr3@example.com");
      const code = async (address: Json) => (await query(c, tokens.access_token, CREATE, { address })).json.data.customerAddressCreate.userErrors.map((e: Json) => e.code);
      assert.deepEqual(await code({ countryCode: "CA", zoneCode: "ON" }), ["ADDRESS1_MISSING"]);
      assert.deepEqual(await code({ address1: "1 Main St" }), ["COUNTRY_CODE_MISSING"]);
      assert.deepEqual(await code({ ...home, address1: "<b>1 Main</b>" }), ["CONTAINS_HTML_TAGS"]);
      assert.deepEqual(await code({ ...home, address1: "x".repeat(300) }), ["TOO_LONG"]);
      assert.deepEqual(await code({ ...home, phoneNumber: "abc" }), ["PHONE_NUMBER_NOT_VALID"]);
      for (const countryCode of ["US", "CA", "AU"]) {
        assert.deepEqual(await code({ address1: "9 Side St", countryCode }), ["ZONE_CODE_MISSING"], countryCode);
      }
      assert.deepEqual(await code({ ...home, zoneCode: "TX" }), ["ZONE_CODE_NOT_VALID"]);
      assert.equal((await query(c, tokens.access_token, LIST)).json.data.customer.addresses.nodes.length, 0);
      assert.deepEqual(await code(home), []);
      assert.deepEqual(await code(home), ["CUSTOMER_ADDRESS_ALREADY_EXISTS"]);
      const { customerAddress, userErrors } = (await query(c, tokens.access_token, CREATE, {
        address: { address1: "9 Side St", countryCode: "US", zoneCode: "TX" },
      })).json.data.customerAddressCreate;
      assert.deepEqual(userErrors, []);
      assert.equal(customerAddress.zoneCode, "TX");

      // CountryCode ZZ is a valid GraphQL enum literal but not a real country: must map to COUNTRY_NOT_EXIST without GraphQL serialization errors.
      const badCountryCreate = await query(c, tokens.access_token, CREATE, { address: { address1: "1 Main St", countryCode: "ZZ" } });
      assert.equal(badCountryCreate.json.errors, undefined, JSON.stringify(badCountryCreate.json.errors));
      assert.equal(badCountryCreate.json.data.customerAddressCreate.customerAddress, null);
      assert.deepEqual(badCountryCreate.json.data.customerAddressCreate.userErrors.map((e: Json) => [e.code, e.field]), [["COUNTRY_NOT_EXIST", ["address", "countryCode"]]]);

      const badCountryUpdate = await query(c, tokens.access_token, UPDATE, { addressId: customerAddress.id, address: { countryCode: "ZZ" } });
      assert.equal(badCountryUpdate.json.errors, undefined, JSON.stringify(badCountryUpdate.json.errors));
      assert.equal(badCountryUpdate.json.data.customerAddressUpdate.customerAddress, null);
      assert.deepEqual(badCountryUpdate.json.data.customerAddressUpdate.userErrors.map((e: Json) => [e.code, e.field]), [["COUNTRY_NOT_EXIST", ["address", "countryCode"]]]);
    });

    test("a buyer updating an address with no zone must supply a valid zone", async () => {
      const email = "addr-no-zone@example.com";
      const { tokens } = await signIn(c, client, email);
      const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, email)));
      const created = await admin(`/customers/${customer.id}/addresses`, { address: { address1: "9 Side St", countryCode: "US" } });
      assert.equal(created.status, 201);
      assert.equal((await created.json() as Json).address.provinceCode, null);
      const { id } = (await query(c, tokens.access_token, LIST)).json.data.customer.addresses.nodes[0];
      const update = async (address: Json) => (await query(c, tokens.access_token, UPDATE, { addressId: id, address })).json.data.customerAddressUpdate;

      const missing = await update({ city: "Austin" });
      assert.equal(missing.customerAddress, null);
      assert.deepEqual(missing.userErrors.map((e: Json) => [e.code, e.field]), [["ZONE_CODE_MISSING", ["address", "zoneCode"]]]);
      const invalid = await update({ zoneCode: "ON" });
      assert.equal(invalid.customerAddress, null);
      assert.deepEqual(invalid.userErrors.map((e: Json) => [e.code, e.field]), [["ZONE_CODE_NOT_VALID", ["address", "zoneCode"]]]);
      const repaired = await update({ city: "Austin", zoneCode: "TX" });
      assert.deepEqual(repaired.userErrors, []);
      assert.deepEqual(repaired.customerAddress, { id, address1: "9 Side St", city: "Austin" });
    });

    test("one customer cannot read, change or delete another's address", async () => {
      const owner = await signIn(c, client, "owner2@example.com");
      const mine = (await query(c, owner.tokens.access_token, CREATE, { address: home })).json.data.customerAddressCreate.customerAddress;
      const intruder = await signIn(c, client, "intruder@example.com");
      const edit = (await query(c, intruder.tokens.access_token, UPDATE, { addressId: mine.id, address: { city: "Hacked" } })).json.data.customerAddressUpdate;
      assert.equal(edit.userErrors[0].code, "ADDRESS_ID_DOES_NOT_EXIST");
      const del = (await query(c, intruder.tokens.access_token, DELETE, { addressId: mine.id })).json.data.customerAddressDelete;
      assert.equal(del.userErrors[0].code, "ADDRESS_ID_DOES_NOT_EXIST");
      assert.equal((await query(c, intruder.tokens.access_token, LIST)).json.data.customer.addresses.nodes.length, 0);
      const [row] = await t.db.select().from(customerAddresses).where(eq(customerAddresses.orgId, shop.orgId));
      assert.ok(row);
      assert.equal((await query(c, owner.tokens.access_token, LIST)).json.data.customer.addresses.nodes[0].address1, "1 Main St");
    });

    test("every address change queues its own event", async () => {
      const { tokens } = await signIn(c, client, "addr4@example.com");
      const a = (await query(c, tokens.access_token, CREATE, { address: home })).json.data.customerAddressCreate.customerAddress;
      const b = (await query(c, tokens.access_token, CREATE, { address: { ...home, address1: "5 Other St" } })).json.data.customerAddressCreate.customerAddress;
      await query(c, tokens.access_token, UPDATE, { addressId: b.id, address: { city: "Hull" } });
      await query(c, tokens.access_token, DELETE, { addressId: b.id });
      const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "addr4@example.com")));
      const topics = (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId)))
        .filter((r) => r.topic.startsWith("customer_addresses/") && (r.payload as Json).customer_id === Number(customer.legacyId)).map((r) => r.topic);
      assert.deepEqual(topics.sort(), ["customer_addresses/create", "customer_addresses/create", "customer_addresses/delete", "customer_addresses/update"]);
      assert.ok(a.id);
    });

    test("customerUpdate changes the name and queues customers/update", async () => {
      const { tokens } = await signIn(c, client, "named@example.com");
      const res = await query(c, tokens.access_token, `mutation($input: CustomerUpdateInput!) { customerUpdate(input: $input) { customer { firstName lastName displayName } userErrors { code field message } } }`, { input: { firstName: "Grace", lastName: "Hopper" } });
      assert.deepEqual(res.json.data.customerUpdate.customer, { firstName: "Grace", lastName: "Hopper", displayName: "Grace Hopper" });
      const bad = await query(c, tokens.access_token, `mutation($input: CustomerUpdateInput!) { customerUpdate(input: $input) { customer { firstName } userErrors { code } } }`, { input: { firstName: "<script>" } });
      assert.equal(bad.json.data.customerUpdate.userErrors[0].code, "CONTAINS_HTML_TAGS");
      assert.ok((await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId))).some((r) => r.topic === "customers/update" && (r.payload as Json).first_name === "Grace"));
    });
  });

  describe("marketing consent", () => {
    const STATE = `{ customer { emailAddress { emailAddress marketingState } } }`;
    test("subscribing and unsubscribing records each decision with its source and time, and a repeat records nothing", async () => {
      const { tokens } = await signIn(c, client, "consent@example.com");
      assert.equal((await query(c, tokens.access_token, STATE)).json.data.customer.emailAddress.marketingState, "NOT_SUBSCRIBED");
      const sub = await query(c, tokens.access_token, `mutation { customerEmailMarketingSubscribe { emailAddress { marketingState } userErrors { code message } } }`);
      assert.deepEqual(sub.json.data.customerEmailMarketingSubscribe, { emailAddress: { marketingState: "SUBSCRIBED" }, userErrors: [] });
      await query(c, tokens.access_token, `mutation { customerEmailMarketingSubscribe { userErrors { code } } }`);
      c.clock.now += 60_000;
      const unsub = await query(c, tokens.access_token, `mutation { customerEmailMarketingUnsubscribe { emailAddress { marketingState } } }`);
      assert.equal(unsub.json.data.customerEmailMarketingUnsubscribe.emailAddress.marketingState, "UNSUBSCRIBED");
      const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "consent@example.com")));
      const ledger = await t.db.select().from(customerConsents).where(eq(customerConsents.customerId, customer.id)).orderBy(customerConsents.consentedAt);
      assert.deepEqual(ledger.map((r) => [r.state, r.source]), [["subscribed", "account"], ["unsubscribed", "account"]]);
      assert.equal(ledger[0].consentedAt.getTime(), c.clock.now - 60_000);
      assert.equal(customer.acceptsMarketing, false);
      assert.equal(customer.marketingConsentSource, "account");
      const events = (await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "customers/marketing_consent_update")))).filter((r) => (r.payload as Json).id === Number(customer.legacyId));
      assert.equal(events.length, 2);
      assert.equal((events[0].payload as Json).marketing_consent.source, "account");
    });

    test("customerEmailMarketingOptIn returns customerEmailAddress, and missing-customer errors use schema-valid enum codes", async () => {
      const email = "optin@example.com";
      const { tokens } = await signIn(c, client, email);
      const optIn = await query(c, tokens.access_token, `mutation { customerEmailMarketingOptIn { customerEmailAddress { emailAddress marketingState } userErrors { code field message } } }`);
      assert.equal(optIn.status, 200);
      assert.equal(optIn.json.errors, undefined, JSON.stringify(optIn.json.errors));
      assert.deepEqual(optIn.json.data.customerEmailMarketingOptIn, {
        customerEmailAddress: { emailAddress: email, marketingState: "SUBSCRIBED" },
        userErrors: [],
      });

      // Missing customer must return schema-valid enum codes (EMAIL_ADDRESS_NOT_FOUND, never INTERNAL_ERROR) across all three mutations.
      const schema = await customerAccountSchema();
      const missingCtx = {
        db: t.db,
        deps: c.deps,
        secret: c.deps.secret!,
        principal: { orgId: shop.orgId, customerId: randomUUIDv7(), clientId: client.clientId, sessionId: randomUUIDv7(), scope: "openid email customer-account-api:full" },
        memo: new Map(),
      };
      const optInMissing = await graphql({
        schema, fieldResolver, contextValue: missingCtx,
        source: `mutation { customerEmailMarketingOptIn { customerEmailAddress { emailAddress } userErrors { code field message } } }`,
      });
      assert.equal(optInMissing.errors, undefined, JSON.stringify(optInMissing.errors));
      assert.equal((optInMissing.data as Json).customerEmailMarketingOptIn.customerEmailAddress, null);
      assert.equal((optInMissing.data as Json).customerEmailMarketingOptIn.userErrors[0].code, "EMAIL_ADDRESS_NOT_FOUND");

      for (const field of ["customerEmailMarketingSubscribe", "customerEmailMarketingUnsubscribe"] as const) {
        const res = await graphql({
          schema, fieldResolver, contextValue: missingCtx,
          source: `mutation { ${field} { emailAddress { emailAddress } userErrors { code field message } } }`,
        });
        assert.equal(res.errors, undefined, JSON.stringify(res.errors));
        assert.equal((res.data as Json)[field].emailAddress, null);
        assert.equal((res.data as Json)[field].userErrors[0].code, "EMAIL_ADDRESS_NOT_FOUND");
      }
    });

    test("the consent ledger cannot be edited", async () => {
      const [row] = await t.db.select().from(customerConsents).limit(1);
      await assert.rejects(() => t.db.update(customerConsents).set({ source: "forged" }).where(eq(customerConsents.id, row.id)), /./);
    });

    test("an operator records consent from the admin API with source admin", async () => {
      const { tokens } = await signIn(c, client, "consent2@example.com");
      const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "consent2@example.com")));
      const res = await admin(`/customers/${customer.id}/marketing-consent`, { state: "subscribed" });
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as Json).source, "admin");
      assert.equal((await query(c, tokens.access_token, STATE)).json.data.customer.emailAddress.marketingState, "SUBSCRIBED");
      assert.equal((await admin(`/customers/${customer.id}/marketing-consent`, { state: "maybe" })).status, 400);
    });
  });

  describe("order status page", () => {
    const linkOf = async (email: string) => {
      const { order } = await place(email);
      const { tokens } = await signIn(c, client, email);
      const url = (await query(c, tokens.access_token, "query($id: ID!) { order(id: $id) { statusPageUrl } }", { id: `gid://shopify/Order/${order.legacyId}` })).json.data.order.statusPageUrl as string;
      return { order, path: url.replace("http://archway.test", "") };
    };

    test("the signed link shows the order without signing in: number, payment, shipping, items and totals", async () => {
      const { order, path } = await linkOf("status@example.com");
      const res = await c.app.request(path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const html = await res.text();
      assert.match(html, new RegExp(`Order #${order.number}`));
      assert.match(html, /data-testid="payment-status">Paid</);
      assert.match(html, /data-testid="fulfillment-status">Not shipped yet</);
      assert.match(html, /Tee|Large/);
    });

    test("a changed signature, a link for another order and a link without a signature are all 404", async () => {
      const { order, path } = await linkOf("status2@example.com");
      const sig = new URL(`http://x${path}`).searchParams.get("sig")!;
      assert.equal((await c.app.request(path.replace(sig, `${sig.slice(0, -2)}AA`))).status, 404);
      assert.equal((await c.app.request(path.replace(/\/\d+\?/, `/${order.legacyId + 1n}?`))).status, 404);
      assert.equal((await c.app.request(path.split("?")[0])).status, 404);
    });

    test("it shows a shipment's tracking link and a refund, and never a javascript: link", async () => {
      const { order, path } = await linkOf("status3@example.com");
      const [line] = await t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
      const [location] = await t.db.select().from(locations).where(eq(locations.orgId, shop.orgId));
      const id = randomUUIDv7();
      await t.db.insert(fulfillments).values({ orgId: shop.orgId, id, orderId: order.id, locationId: location.id, status: "success", trackingCompany: "UPS", trackingNumber: "1Z999", trackingUrl: "javascript:alert(1)" });
      await t.db.insert(fulfillmentLines).values({ orgId: shop.orgId, fulfillmentId: id, orderId: order.id, orderLineId: line.id, quantity: 1 });
      await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      const html = await (await c.app.request(path)).text();
      assert.match(html, /data-testid="fulfillment-status">Shipped</);
      assert.match(html, /UPS 1Z999/);
      assert.ok(!html.includes("javascript:"));
    });

    test("the confirmation email links to it", async () => {
      c.mailbox.sent.length = 0;
      const { order } = await place("mail@example.com");
      const { settleBackgroundEmails } = await import("../email/deliver.ts");
      const { deliverEmails } = await import("../email/deliver.ts");
      for (let i = 0; i < 10 && (await deliverEmails(t.db, c.deps.email, {})).claimed > 0; i++);
      await settleBackgroundEmails();
      const message = c.mailbox.sent.find((m) => m.to === "mail@example.com" && m.subject.includes(String(order.number)));
      assert.ok(message, "a confirmation was mailed");
      assert.match(message.text, new RegExp(`/orders/status/${shop.orgId}/${order.legacyId}\\?sig=`));
      assert.match(message.html, /View your order status|order status/i);
    });
  });

  describe("privacy requests", () => {
    const customerOf = async (email: string) => (await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, email))))[0];

    test("a data request returns what is held and queues customers/data_request", async () => {
      const { order } = await place("data@example.com");
      const { tokens } = await signIn(c, client, "data@example.com");
      await query(c, tokens.access_token, `mutation($a: CustomerAddressInput!) { customerAddressCreate(address: $a) { userErrors { code } } }`, { a: { address1: "1 Main St", countryCode: "CA", zoneCode: "ON" } });
      await query(c, tokens.access_token, `mutation { customerEmailMarketingSubscribe { userErrors { code } } }`);
      const customer = await customerOf("data@example.com");
      assert.equal((await admin(`/customers/${customer.id}/privacy/data-request`, {})).status, 400, "who asked is required");
      const res = await admin(`/customers/${customer.id}/privacy/data-request`, { by: "mike", reason: "asked by email" });
      assert.equal(res.status, 200);
      const data = await res.json() as Json;
      assert.equal(data.customer.email, "data@example.com");
      assert.equal(data.addresses.length, 1);
      assert.equal(data.marketingConsent[0].source, "account");
      assert.equal(data.orders[0].number, order.number);
      assert.equal(data.orders[0].shippingAddress.name, "Ada Lovelace");
      const row = (await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "customers/data_request")))).find((r) => (r.payload as Json).data_request.id === data.requestId);
      assert.deepEqual((row!.payload as Json).orders_requested, [Number(order.legacyId)]);
    });


    /** A recording adapter: what the dispatcher would have sent to the platform. */
    const recorder = (make: typeof ga4Adapter | typeof metaAdapter) => {
      const sent: ProviderRequest[] = [];
      const adapter = (make as any)({ measurementId: "G", apiSecret: "s", pixelId: "1", accessToken: "t" }, async (r: ProviderRequest) => { sent.push(r); return { status: 204 }; });
      return { adapter, sent };
    };
    const seedEvent = (eventId: string, name: string, clientId: string | null, sessionId: string | null = null) =>
      t.db.insert(events).values({ orgId: shop.orgId, id: randomUUIDv7(), eventId, name, source: "browser", clientId, sessionId, occurredAt: new Date(), context: { userAgent: "t" }, data: {} });

    test("the data export holds the pixel's and the server's events about the person's orders and browsers; redaction erases the order events, unlinks the browser's others and keeps the delivery rows from re-sending", async () => {
      const { order } = await place("tracked@example.com");
      await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      const purchase = purchaseEventId(order.legacyId);
      await seedEvent(purchase, "checkout_completed", "client-tracked", "session-tracked");
      await seedEvent("page-view-tracked-1", "page_viewed", "client-tracked", "session-tracked");
      await seedEvent("page-view-other-1", "page_viewed", "client-someone-else", "session-other");
      const ga4 = recorder(ga4Adapter);
      assert.equal((await dispatchServerEvents(t.db, [ga4.adapter])).sent >= 1, true);
      const customer = await customerOf("tracked@example.com");

      const data = await (await admin(`/customers/${customer.id}/privacy/data-request`, { by: "mike" })).json() as Json;
      assert.deepEqual(data.events.map((e: Json) => e.eventId).sort(), ["page-view-tracked-1", purchase, purchase].sort(), "both reports of the purchase and the browser's other event");
      assert.deepEqual([...new Set(data.events.map((e: Json) => e.source))].sort(), ["browser", "server"]);
      assert.ok(!data.events.some((e: Json) => e.clientId === "client-someone-else"));
      assert.equal(data.eventsTruncated, false);
      assert.deepEqual(data.serverEventDeliveries.map((d: Json) => [d.eventId, d.provider, d.status]), [[purchase, "ga4", "sent"]]);

      const redacted = await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" });
      assert.equal(redacted.status, 200, JSON.stringify(await redacted.json()));
      const left = await t.db.select().from(events).where(eq(events.orgId, shop.orgId));
      assert.equal(left.filter((e) => e.eventId === purchase).length, 0, "the events of the order are erased");
      const view = left.find((e) => e.eventId === "page-view-tracked-1")!;
      assert.deepEqual([view.clientId, view.sessionId, view.context], [null, null, {}], "the browser's other events stay, unlinked");
      assert.equal(left.find((e) => e.eventId === "page-view-other-1")!.clientId, "client-someone-else", "nobody else's event changes");
      const anonymised = await t.db.select().from(serverEventDeliveries).where(and(eq(serverEventDeliveries.orgId, shop.orgId), eq(serverEventDeliveries.provider, "ga4")));
      assert.ok(anonymised.some((d) => d.eventId.startsWith("redacted:") && d.status === "sent"), "the delivery row stays, without the order's name");
      assert.equal((await t.db.select().from(serverEventDeliveries).where(and(eq(serverEventDeliveries.orgId, shop.orgId), eq(serverEventDeliveries.eventId, purchase)))).length, 0, "no delivery row names the order");
      // Nothing is sent again, to the platform that has the row or to one that never saw it.
      const ga4Again = recorder(ga4Adapter);
      const meta = recorder(metaAdapter);
      await dispatchServerEvents(t.db, [ga4Again.adapter, meta.adapter]);
      assert.ok(!JSON.stringify([ga4Again.sent, meta.sent]).includes(purchase), "a redacted customer's order is reported to no platform, new or old");
      assert.equal((await t.db.select().from(events).where(and(eq(events.orgId, shop.orgId), eq(events.eventId, purchase)))).length, 0, "and no event is written for it");
    });

    test("redaction is refused while an order still has to ship, and goes through with force", async () => {
      await place("redact1@example.com");
      const customer = await customerOf("redact1@example.com");
      const refused = await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" });
      assert.equal(refused.status, 409);
      assert.match(((await refused.json()) as Json).error, /still have to be shipped/);
      assert.equal((await customerOf("redact1@example.com")).redactedAt, null);
      assert.equal((await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike", force: true })).status, 200);
    });

    test("redaction removes the person from the customer, their orders, addresses, sessions and queued events, and keeps the money", async () => {
      const { order } = await place("redact2@example.com");
      await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      const { tokens } = await signIn(c, client, "redact2@example.com");
      await query(c, tokens.access_token, `mutation($a: CustomerAddressInput!) { customerAddressCreate(address: $a) { userErrors { code } } }`, { a: { address1: "1 Main St", countryCode: "CA", zoneCode: "ON" } });
      await query(c, tokens.access_token, `mutation($input: CustomerUpdateInput!) { customerUpdate(input: $input) { userErrors { code } } }`, { input: { firstName: "Ada" } });
      const customer = await customerOf("redact2@example.com");
      const link = (await query(c, tokens.access_token, "query($id: ID!) { order(id: $id) { statusPageUrl } }", { id: `gid://shopify/Order/${order.legacyId}` })).json.data.order.statusPageUrl.replace("http://archway.test", "");
      assert.equal((await c.app.request(link)).status, 200);

      const res = await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike", reason: "erasure request 42" });
      assert.equal(res.status, 200);
      const result = await res.json() as Json;
      assert.deepEqual(result.ordersRedacted, [Number(order.legacyId)]);

      const after = await customerOf(`redacted-${customer.legacyId}@redacted.invalid`);
      assert.ok(after.redactedAt);
      assert.equal(after.firstName, null);
      assert.equal(after.phone, null);
      const [kept] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      assert.equal(kept.email, `redacted-${order.legacyId}@redacted.invalid`);
      assert.equal(kept.shippingAddress, null);
      assert.equal(kept.phone, null);
      assert.equal(kept.totalMinor, order.totalMinor, "the money stays");
      assert.equal((await t.db.select().from(customerAddresses).where(eq(customerAddresses.customerId, customer.id))).length, 0);
      assert.equal((await query(c, tokens.access_token, "{ customer { id } }")).status, 401, "sessions are revoked");
      assert.equal((await c.app.request(link)).status, 404, "the status link dies with the person");
      const rows = await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId));
      const personal = rows.filter((r) => JSON.stringify(r.payload).includes("redact2@example.com"));
      assert.deepEqual(personal.map((r) => r.topic), [], "no queued event still names the address");
      assert.ok(rows.some((r) => r.topic === "customers/redact" && (r.payload as Json).redact_request.id === result.requestId));
    });

    test("redacting twice is safe and says so; a sign-in after redaction starts a fresh customer", async () => {
      const { order } = await place("redact3@example.com");
      await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      const customer = await customerOf("redact3@example.com");
      const first = await (await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" })).json() as Json;
      const again = await (await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" })).json() as Json;
      assert.equal(again.alreadyRedacted, true);
      assert.equal(again.requestId, first.requestId);
      assert.equal((await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "customers/redact")))).filter((r) => (r.payload as Json).customer.id === Number(customer.legacyId)).length, 1);
      const { tokens } = await signIn(c, client, "redact3@example.com");
      assert.deepEqual((await query(c, tokens.access_token, "{ customer { orders(first: 5) { nodes { name } } } }")).json.data.customer.orders.nodes, []);
      assert.equal((await admin(`/customers/${customer.id}/privacy/data-request`, { by: "mike" })).status, 409, "nothing personal is held for the redacted customer");
    });

    test("a pending confirmation email for a redacted customer is never sent", async () => {
      c.mailbox.sent.length = 0;
      const { order } = await place("redact4@example.com");
      await t.db.update(orders).set({ fulfillmentStatus: "fulfilled" }).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
      const customer = await customerOf("redact4@example.com");
      await admin(`/customers/${customer.id}/privacy/redact`, { by: "mike" });
      const { deliverEmails, settleBackgroundEmails } = await import("../email/deliver.ts");
      for (let i = 0; i < 10 && (await deliverEmails(t.db, c.deps.email, {})).claimed > 0; i++);
      await settleBackgroundEmails();
      assert.deepEqual(c.mailbox.sent.filter((m) => m.to.includes("redact4") || m.to.includes("redacted-")), []);
    });

    test("the admin routes need the admin token", async () => {
      const customer = await customerOf("data@example.com");
      const res = await c.app.request(`/admin/v1/orgs/${shop.orgId}/customers/${customer.id}/privacy/redact`, { method: "POST", body: "{}" });
      assert.equal(res.status, 401);
    });
  });

  describe("CORS on Customer Account GraphQL and OIDC endpoints", () => {
    test("answers OPTIONS preflight and sets Access-Control-Allow-Origin for browser PKCE flows on createApp and createShopApp", async () => {
      const origin = "https://storefront.example.com";
      const shopNum = shopNumber(shop.orgId);
      const prevClock = c.clock.now;
      c.clock.now = Date.now();
      let tokens: Awaited<ReturnType<typeof signIn>>["tokens"];
      try {
        ({ tokens } = await signIn(c, client, "cors-buyer@example.com"));
      } finally {
        c.clock.now = prevClock;
      }
      const env = { ARCHWAY_CUSTOMER_SECRET: "customer-secret-for-cors-test-0123456789abcdef", ARCHWAY_PUBLIC_URL: "https://api.example.com" };
      const singleApp = await createApp(t.db, undefined, opsDepsFromEnv(env, t.db));
      const shopApp = await createShopApp(t.db, {
        env,
        forShop(_orgId, _checkout, ops) {
          ops.customer = { ...ops.customer!, secret: env.ARCHWAY_CUSTOMER_SECRET };
        },
      });
      const endpoints = [
        { path: `/${shopNum}/account/customer/api/2026-10/graphql`, method: "POST" },
        { path: `/authentication/${shopNum}/oauth/token`, method: "POST" },
        { path: `/authentication/${shopNum}/oauth/logout`, method: "POST" },
        { path: `/.well-known/openid-configuration`, method: "GET" },
      ];
      for (const app of [singleApp, shopApp]) {
        for (const { path, method } of endpoints) {
          const preflight = await app.request(path, {
            method: "OPTIONS",
            headers: {
              origin,
              "access-control-request-method": method,
              "access-control-request-headers": "authorization, content-type",
            },
          });
          assert.equal(preflight.status, 204, `${path} OPTIONS should return 204`);
          assert.equal(preflight.headers.get("access-control-allow-origin"), "*", `${path} ACAO`);
          const allowHeaders = (preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase();
          assert.ok(allowHeaders.includes("authorization"), `${path} must allow Authorization header, got ${allowHeaders}`);
          assert.ok(allowHeaders.includes("content-type"), `${path} must allow Content-Type header, got ${allowHeaders}`);
        }
        const gql = await app.request(`/${shopNum}/account/customer/api/2026-10/graphql`, {
          method: "POST",
          headers: { origin, "content-type": "application/json", authorization: tokens.access_token },
          body: JSON.stringify({ query: "{ customer { emailAddress { emailAddress } } }" }),
        });
        assert.equal(gql.status, 200);
        assert.equal(gql.headers.get("access-control-allow-origin"), "*");
        const gqlBody = await gql.json() as { data?: { customer?: { emailAddress?: { emailAddress?: string } } } };
        assert.equal(gqlBody.data?.customer?.emailAddress?.emailAddress, "cors-buyer@example.com");
      }
      const discovery = await singleApp.request(`/authentication/${shopNum}/.well-known/openid-configuration`, { headers: { origin } });
      assert.equal(discovery.status, 200);
      assert.equal(discovery.headers.get("access-control-allow-origin"), "*");
    });
  });
});

describe("OAuth clients (admin)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let c: CustomerTestApp;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("acclients");
    shop = await seedShop(t.db);
    await seedKey(t.db, shop.orgId, ADMIN_TOKEN);
    c = customerApp(t.db, new FakeStripe());
  });
  after(async () => {
    restoreLog();
    await t.drop();
  });
  const call = (method: string, path: string, body: Record<string, unknown>, token: string | null = ADMIN_TOKEN) =>
    c.app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" }, body: JSON.stringify(body) });

  test("registering a client returns its secret once, keeps only a hash, and queues an event without the secret", async () => {
    assert.equal((await call("POST", "/customer-account/clients", { redirectUris: ["https://shop.test/account/authorize"] }, null)).status, 401);
    const res = await call("POST", "/customer-account/clients", { redirectUris: ["https://shop.test/account/authorize"] });
    assert.equal(res.status, 201);
    const made = await res.json() as Json;
    assert.match(made.clientId, /^shp_/);
    assert.ok(made.clientSecret.length >= 32);
    const [row] = await t.db.select().from(customerAccountClients).where(eq(customerAccountClients.clientId, made.clientId));
    assert.notEqual(row.clientSecretSha256, made.clientSecret);
    const events = (await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "customer_account_clients/create"))));
    assert.equal(events.length, 1);
    assert.ok(!JSON.stringify(events[0].payload).includes(made.clientSecret));
    assert.equal((events[0].payload as Json).client_id, made.clientId);
    const sec = await signIn(c, { clientId: made.clientId, clientSecret: made.clientSecret, shop: shopNumber(shop.orgId) }, "registered@example.com");
    assert.ok(sec.tokens.access_token);
  });

  test("a redirect address must be https (or http on this machine) with no fragment, and a client id is not reused", async () => {
    for (const bad of [["http://shop.example/cb"], ["https://shop.example/cb#frag"], ["javascript:alert(1)"], [], "https://shop.example/cb"]) {
      assert.equal((await call("POST", "/customer-account/clients", { redirectUris: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call("POST", "/customer-account/clients", { redirectUris: ["http://127.0.0.1:3000/cb"], clientId: "shp_fixed_id_0001", clientSecret: "x".repeat(20) })).status, 201);
    assert.equal((await call("POST", "/customer-account/clients", { redirectUris: ["https://shop.example/cb"], clientId: "shp_fixed_id_0001" })).status, 409);
  });

  test("updating redirect addresses queues an event, and an unknown client is a 404", async () => {
    assert.equal((await call("PATCH", "/customer-account/clients/shp_fixed_id_0001", { redirectUris: ["https://new.example/cb"] })).status, 200);
    const [row] = await t.db.select().from(customerAccountClients).where(eq(customerAccountClients.clientId, "shp_fixed_id_0001"));
    assert.deepEqual(row.redirectUris, ["https://new.example/cb"]);
    assert.equal((await t.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "customer_account_clients/update")))).length, 1);
    assert.equal((await call("PATCH", "/customer-account/clients/shp_nope_00000000", { redirectUris: ["https://new.example/cb"] })).status, 404);
  });
});
