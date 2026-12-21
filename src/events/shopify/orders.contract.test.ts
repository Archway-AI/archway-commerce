// Payload contract of the orders family: after a real write (a Stripe checkout, an admin fulfilment, refund, edit, cancel or draft order, a Stripe
// dispute), each topic's delivery has the shape of its synthetic sample (samples.ts) and carries the order's real values.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../../admin/routes.ts";
import { derivedLegacyId } from "../../admin-graphql/gids.ts";
import { beginCheckout, deliver, fakeDeps, FakeStripe, seedShop, sessionObject, stripeEvent, testDatabase } from "../../checkout/test-support.ts";
import type { Shop } from "../../checkout/test-support.ts";
import type { MockShop } from "../../content/test-support.ts";
import type { Db } from "../../db/client.ts";
import { customerAddresses, customers, draftOrders, orderLines, orders, shops } from "../../db/schema.ts";
import { emailDepsFromEnv } from "../../email/config.ts";
import { seedKey, testKey } from "../../governance/test-support.ts";
import { setLogSink } from "../../ops/log.ts";
import { createApp } from "../../server.ts";
import { recoverHistoricalLineTaxes } from "../../tax/historical-line-tax.ts";
import { outboxDepsFromEnv } from "../../webhooks/outbox.ts";
import { settleWebhookDeliveries } from "../webhooks.ts";
import type { EventsConfig } from "../webhooks.ts";
import { assertMatchesSample, SAMPLES, shapeDifferences, webhookProbe } from "./contract-support.ts";
import type { Allow, Delivered } from "./contract-support.ts";

type Json = any;
const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };
const TOKEN = testKey("orders-contract-owner");

const TOPICS = [
  "orders/create", "orders/paid", "orders/updated", "orders/cancelled", "orders/fulfilled", "orders/partially_fulfilled", "orders/edited", "refunds/create",
  "fulfillments/create", "fulfillments/update", "draft_orders/create", "draft_orders/update", "draft_orders/delete", "disputes/create", "disputes/update",
];

// The differences Archway keeps on purpose. Each has its reason.
const ORDER_ALLOW: Allow = {
  emptyOk: { "line_items[].attributed_staffs": "Archway records no staff member as the seller of a line" },
};
const REFUND_ALLOW: Allow = {
  emptyOk: { "refund_line_items": "this refund is of an amount, not of lines, so it names no lines (a line refund fills them: src/orders/refund-lines.test.ts)" },
};
const sampleOf = (topic: string) => SAMPLES[topic] as Json;

describe("orders family payloads match the samples", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let db: Db;
  let app: Awaited<ReturnType<typeof createApp>>;
  const stripe = new FakeStripe();
  let probe: ReturnType<typeof webhookProbe>;
  let restoreLog: () => void;

  const admin = async (method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const ok = async (method: string, path: string, body?: unknown, status = 200) => {
    const res = await admin(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    return res.json;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("whkord");
    db = t.db;
    shop = await seedShop(db, { stockA: 50 });
    await db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
    await seedKey(db, shop.orgId, TOKEN);
    app = await createApp(db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), events: config });
    probe = webhookProbe({ db, admin } as unknown as MockShop, config);
    await probe.subscribe(...TOPICS);
  });
  after(async () => { await settleWebhookDeliveries(); restoreLog(); await t.drop(); });

  let seq = 0;
  /** A checkout through the real routes: 2 x Small (20.00) and 1 x Large (10.00) with an engraving, SAVE10, flat shipping 5.00, Stripe Tax `tax` (1.95). */
  async function placeOrder(email: string, tax = 195) {
    const i = ++seq;
    const started = await beginCheckout(app, shop, stripe, [
      { variant: shop.A, quantity: 2 }, { variant: shop.B, quantity: 1, attributes: [{ key: "engraving", value: "ADA" }] },
    ], ["SAVE10"], email);
    const c = started.checkout;
    stripe.historicalTaxes.set(started.sessionId, [
      { reference: shop.A.id, quantity: 2, amount: 3600, tax: 156, behavior: "exclusive" },
      { reference: shop.B.id, quantity: 1, amount: 900, tax: 39, behavior: "exclusive" },
    ]);
    const res = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.id, orgId: shop.orgId, sessionId: started.sessionId, amountTotal: Number(c.totalMinor) + tax, email,
      shipping: { amount: Number(c.shippingMinor) }, tax: { amount: tax }, paymentIntent: `pi_whk_${i}`,
    })));
    assert.equal(res.status, 200);
    const [order] = await db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    const lines = await db.select().from(orderLines).where(and(eq(orderLines.orgId, shop.orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.unitPriceMinor));
    return { order, large: lines[0], small: lines[1] };
  }
  const reload = async (id: string) => (await db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, id))))[0];
  const only = (got: Delivered[], topic: string) => {
    const of = got.filter((d) => d.topic === topic);
    assert.equal(of.length, 1, `one ${topic} delivery (got ${got.map((d) => d.topic).join(", ")})`);
    return of[0].body as Json;
  };
  /** A nested element whose sample array is empty is checked against the sample of the topic that has one. */
  const assertShape = (label: string, ours: Json, sample: Json, allow: Allow = {}) => {
    const diffs = shapeDifferences(label, ours, allow, sample);
    assert.deepEqual(diffs, [], `${label} differs from the sample:\n${diffs.join("\n")}`);
  };
  const lineId = (uuid: string) => Number(derivedLegacyId(uuid));

  let first: Awaited<ReturnType<typeof placeOrder>>;

  test("orders/create and orders/paid: the order as Shopify's REST resource", async () => {
    first = await placeOrder("ada@example.com");
    // The checkout made Ada a customer with no address book; a default address (a fixture row) lets the comparison reach customer.default_address.
    const [ada] = await db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "ada@example.com")));
    await db.insert(customerAddresses).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 900001n, customerId: ada.id, firstName: "Ada", lastName: "Lovelace",
      address1: "1 Main St", city: "Toronto", zoneCode: "ON", countryCode: "CA", zip: "M5V 1A1", isDefault: true });
    const got = await probe.collect();
    for (const topic of ["orders/create", "orders/paid"]) {
      const body = only(got, topic);
      assertMatchesSample(topic, body, ORDER_ALLOW);
      assert.equal(body.id, Number(first.order.legacyId));
      assert.equal(body.admin_graphql_api_id, `gid://shopify/Order/${first.order.legacyId}`);
      assert.equal(body.order_number, first.order.number);
      assert.equal(body.total_line_items_price, "50.00");
      assert.equal(body.total_discounts, "5.00");
      assert.equal(body.subtotal_price, "45.00");
      assert.equal(body.total_tax, "1.95");
      assert.equal(body.total_price, "51.95");
      assert.equal(body.total_price_set.shop_money.amount, "51.95");
      assert.equal(body.total_price_set.shop_money.currency_code, "CAD");
      assert.equal(body.total_shipping_price_set.shop_money.amount, "5.00");
      assert.equal(body.financial_status, "paid");
      assert.equal(body.email, "ada@example.com");
      assert.equal(body.source_name, "web");
      assert.deepEqual(body.discount_codes, [{ code: "SAVE10", amount: "5.00", type: "percentage" }]);
      assert.equal(body.discount_applications[0].type, "discount_code");
      assert.equal(body.discount_applications[0].value_type, "percentage");
      assert.equal(body.tax_lines[0].price, "1.95");
      assert.equal(body.shipping_lines[0].price, "5.00");
      assert.deepEqual(body.payment_gateway_names, ["stripe"]);
      const [small, large] = [first.small, first.large].map((l) => body.line_items.find((x: Json) => x.id === lineId(l.id)));
      assert.deepEqual([small.title, small.variant_title, small.name, small.quantity, small.price, small.variant_id], ["Tee", "Small", "Tee - Small", 2, "20.00", 11]);
      assert.deepEqual([large.title, large.variant_title, large.quantity, large.price, large.product_id], ["Tee", "Large", 1, "10.00", 100]);
      assert.equal(small.admin_graphql_api_id, `gid://shopify/LineItem/${first.small.id}`);
      assert.deepEqual(large.properties, [{ name: "engraving", value: "ADA" }]);
      assert.equal(small.fulfillable_quantity, 2);
      assert.equal(small.discount_allocations[0].discount_application_index, 0);
      assertShape("line_items[].discount_allocations[]", small.discount_allocations[0], sampleOf("refunds/create").refund_line_items[3].line_item.discount_allocations[0]);
      const [customer] = await db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "ada@example.com")));
      assert.deepEqual([body.customer.id, body.customer.first_name, body.customer.last_name, body.customer.email], [Number(customer.legacyId), "Ada", "Lovelace", "ada@example.com"]);
      assert.equal(body.customer.admin_graphql_api_id, `gid://shopify/Customer/${customer.legacyId}`);
      assert.deepEqual([body.customer.default_address.id, body.customer.default_address.customer_id, body.customer.default_address.address1, body.customer.default_address.country_name, body.customer.default_address.province_code, body.customer.default_address.default],
        [900001, Number(customer.legacyId), "1 Main St", "Canada", "ON", true]);
      assert.deepEqual([body.shipping_address.address1, body.shipping_address.city, body.shipping_address.country, body.shipping_address.country_code, body.shipping_address.province_code, body.shipping_address.name],
        ["1 Main St", "Toronto", "Canada", "CA", "ON", "Ada Lovelace"]);
      assert.equal(body.billing_address.address1, "1 Main St");
    }
  });

  let shipped: Json;

  test("fulfillments/create and orders/partially_fulfilled: a fulfilment of one unit with tracking", async () => {
    shipped = (await ok("POST", `/orders/${first.order.number}/fulfillments`, {
      lines: [{ orderLineId: first.small.id, quantity: 1 }], trackingCompany: "UPS", trackingNumber: "1Z999", trackingUrl: "https://ups.example/1Z999",
    }, 201)).fulfillment;
    const got = await probe.collect();
    const f = only(got, "fulfillments/create");
    assertMatchesSample("fulfillments/create", f);
    assert.equal(f.order_id, Number(first.order.legacyId));
    assert.equal(f.status, "success");
    assert.deepEqual([f.tracking_company, f.tracking_number, f.tracking_numbers, f.tracking_url], ["UPS", "1Z999", ["1Z999"], "https://ups.example/1Z999"]);
    assert.equal(f.name, `#${first.order.number}.1`);
    assert.deepEqual(f.line_items.map((l: Json) => [l.id, l.title, l.quantity, l.fulfillable_quantity]), [[lineId(first.small.id), "Tee", 1, 1]]);
    assert.equal(f.destination.address1, "1 Main St");
    const order = only(got, "orders/partially_fulfilled");
    assertMatchesSample("orders/partially_fulfilled", order, ORDER_ALLOW);
    assert.equal(order.fulfillment_status, "partial");
    assert.equal(order.line_items.find((l: Json) => l.id === lineId(first.small.id)).fulfillment_status, "partial");
    assertShape("orders/partially_fulfilled fulfillments[]", order.fulfillments[0], sampleOf("fulfillments/create"));
  });

  test("fulfillments/update: new tracking", async () => {
    await ok("PATCH", `/fulfillments/${shipped.id}`, { expectedVersion: shipped.version, trackingNumber: "1Z888" });
    const f = only(await probe.collect(), "fulfillments/update");
    assertMatchesSample("fulfillments/update", f);
    assert.equal(f.tracking_number, "1Z888");
    assert.equal(f.admin_graphql_api_id, `gid://shopify/Fulfillment/${f.id}`);
  });

  test("refunds/create: a refund through Stripe, with its transaction and the amount no line explains", async () => {
    await ok("POST", `/orders/${first.order.number}/refunds`, { amountMinor: 700, reason: "damaged box" }, 201);
    const r = only(await probe.collect(), "refunds/create");
    assertMatchesSample("refunds/create", r, REFUND_ALLOW);
    assert.equal(r.order_id, Number(first.order.legacyId));
    assert.equal(r.note, "damaged box");
    assert.deepEqual(r.transactions.map((x: Json) => [x.kind, x.status, x.amount, x.gateway]), [["refund", "success", "7.00", "stripe"]]);
    assert.deepEqual(r.order_adjustments.map((a: Json) => [a.kind, a.amount]), [["refund_discrepancy", "-7.00"]]);
    // The sample's order_adjustments is empty; an element of Shopify's Refund resource has these keys.
    const set = sampleOf("refunds/create").total_duties_set;
    assertShape("refunds/create order_adjustments[]", r.order_adjustments[0], { id: 1, order_id: 1, refund_id: 1, amount: "", tax_amount: "", kind: "", reason: "", amount_set: set, tax_amount_set: set });
  });

  test("orders/updated: tags changed; the order now carries its fulfilment and its refund", async () => {
    await ok("PATCH", `/orders/${first.order.number}`, { tags: ["vip", "gift"] });
    const body = only(await probe.collect(), "orders/updated");
    assertMatchesSample("orders/updated", body, ORDER_ALLOW);
    assert.equal(body.tags, "vip, gift");
    assert.equal(body.financial_status, "partially_refunded");
    assertShape("orders/updated refunds[]", body.refunds[0], sampleOf("refunds/create"), REFUND_ALLOW);
    assertShape("orders/updated fulfillments[]", body.fulfillments[0], sampleOf("fulfillments/create"));
  });

  test("orders/fulfilled: the rest is shipped", async () => {
    await ok("POST", `/orders/${first.order.number}/fulfillments`, {}, 201);
    const got = await probe.collect();
    const body = only(got, "orders/fulfilled");
    assertMatchesSample("orders/fulfilled", body, ORDER_ALLOW);
    assert.equal(body.fulfillment_status, "fulfilled");
    assert.equal(body.fulfillments.length, 2);
    assert.ok(body.line_items.every((l: Json) => l.fulfillment_status === "fulfilled" && l.fulfillable_quantity === 0));
    assertMatchesSample("fulfillments/create", only(got, "fulfillments/create"), {
      emptyOk: { tracking_numbers: "a fulfilment shipped without tracking has no number; Shopify sends [] then too", tracking_urls: "a fulfilment shipped without tracking has no URL; Shopify sends [] then too" },
    });
  });

  test("disputes/create and disputes/update: a Stripe chargeback on the order's payment", async () => {
    const dispute = (status: string) => ({
      id: "dp_whk_1", object: "dispute", amount: 5195, currency: "cad", charge: "ch_whk_1", payment_intent: first.order.stripePaymentIntentId, reason: "fraudulent", status,
      created: 1_800_000_000, evidence_details: { due_by: 1_800_086_400, has_evidence: false, submission_count: 0 }, is_charge_refundable: false, metadata: {},
    });
    assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.dispute.created", dispute("needs_response")))).status, 200);
    const created = only(await probe.collect(), "disputes/create");
    assertMatchesSample("disputes/create", created);
    assert.deepEqual([created.order_id, created.type, created.amount, created.currency, created.reason, created.status], [Number(first.order.legacyId), "chargeback", "51.95", "CAD", "fraudulent", "needs_response"]);
    assert.equal(created.evidence_due_by, new Date(1_800_086_400_000).toISOString());
    assert.equal((await deliver(app, shop.orgId, stripeEvent("charge.dispute.updated", dispute("under_review")))).status, 200);
    const updated = only(await probe.collect(), "disputes/update");
    assertMatchesSample("disputes/update", updated);
    assert.equal(updated.status, "under_review");
    assert.equal(updated.id, created.id);
  });

  let second: Awaited<ReturnType<typeof placeOrder>>;

  test("orders/edited: one more Large, the Smalls removed", async () => {
    second = await placeOrder("grace@example.com");
    await recoverHistoricalLineTaxes(db, stripe, shop.orgId);
    stripe.taxAmount = 39; // Tax on the extra Large at its discounted price.
    await probe.collect();
    const made = await ok("POST", `/orders/${second.order.number}/edits`, { by: "mike", note: "customer called", changes: [
      { op: "set_quantity", lineId: second.large.id, quantity: 2 }, { op: "remove", lineId: second.small.id },
    ] }, 201);
    const body = only(await probe.collect(), "orders/edited");
    assertMatchesSample("orders/edited", body);
    assert.equal(body.order_edit.id, Number(derivedLegacyId(made.edit.id)));
    assert.equal(body.order_edit.order_id, Number(second.order.legacyId));
    assert.equal(body.order_edit.staff_note, "customer called");
    assert.deepEqual(body.order_edit.line_items, { additions: [{ id: lineId(second.large.id), delta: 1 }], removals: [{ id: lineId(second.small.id), delta: 2 }] });
  });

  test("orders/cancelled: the edited order is cancelled", async () => {
    await ok("POST", `/orders/${second.order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    const got = await probe.collect();
    const body = only(got, "orders/cancelled");
    assertMatchesSample("orders/cancelled", body, ORDER_ALLOW);
    const order = await reload(second.order.id);
    assert.equal(body.cancel_reason, "customer");
    assert.equal(body.cancelled_at, order.cancelledAt!.toISOString());
    // As Shopify does, the cancel also reaches a subscriber of orders/updated, with the same cancelled order.
    const updated = only(got, "orders/updated");
    assertMatchesSample("orders/updated", updated, ORDER_ALLOW);
    assert.deepEqual([updated.id, updated.cancel_reason, updated.cancelled_at], [body.id, "customer", body.cancelled_at]);
    const [large, small] = [second.large, second.small].map((l) => body.line_items.find((x: Json) => x.id === lineId(l.id)));
    assert.deepEqual([large.quantity, large.current_quantity, small.quantity, small.current_quantity], [1, 2, 2, 0]);
    assert.equal(body.current_total_price, "23.78", "51.95 plus 9.39 for the Large, less 37.56 for the two Smalls");
  });

  let draft: Json;

  test("draft_orders/create: lines, a discount, shipping, tax, a customer and addresses", async () => {
    stripe.taxAmount = 130;
    await ok("POST", `/draft-orders`, { email: "ada@example.com", lines: [{ variantId: shop.A.id, quantity: 1 }, { title: "Gift wrap", quantity: 1, priceMinor: 300, requiresShipping: false }],
      discountMinor: 200, shipping: { title: "Courier", priceMinor: 700 }, note: "rush", tags: ["phone"],
      shippingAddress: { firstName: "Ada", lastName: "Lovelace", address1: "2 King St", city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0A1" },
      billingAddress: { first_name: "Ada", last_name: "Lovelace", address1: "3 Queen St", city: "Ottawa", province_code: "ON", country_code: "CA", zip: "K1A 0A2" } }, 201);
    const body = only(await probe.collect(), "draft_orders/create");
    assertMatchesSample("draft_orders/create", body);
    const [row] = await db.select().from(draftOrders).where(and(eq(draftOrders.orgId, shop.orgId), eq(draftOrders.legacyId, BigInt(body.id))));
    draft = row;
    assert.equal(body.name, `#D${row.number}`);
    assert.deepEqual([body.subtotal_price, body.total_tax, body.total_price], ["21.00", "1.30", "29.30"]);
    assert.deepEqual(body.applied_discount && [body.applied_discount.amount, body.applied_discount.value_type], ["2.00", "fixed_amount"]);
    assert.deepEqual(body.shipping_line, { custom: true, handle: null, title: "Courier", price: "7.00" });
    assert.deepEqual(body.line_items.map((l: Json) => [l.title, l.quantity, l.price, l.custom, l.variant_id]), [["Tee", 1, "20.00", false, 11], ["Gift wrap", 1, "3.00", true, null]]);
    assert.equal(body.customer.email, "ada@example.com");
    assert.equal(body.customer.default_address.address1, "1 Main St");
    assert.deepEqual([body.shipping_address.address1, body.shipping_address.province_code, body.shipping_address.country], ["2 King St", "ON", "Canada"]);
    assert.deepEqual([body.billing_address.address1, body.billing_address.first_name], ["3 Queen St", "Ada"]);
    assert.equal(body.tags, "phone");
  });

  test("draft_orders/update and draft_orders/delete", async () => {
    await ok("PATCH", `/draft-orders/${draft.id}`, { expectedVersion: draft.version, note: "not so rush" });
    const updated = only(await probe.collect(), "draft_orders/update");
    assertMatchesSample("draft_orders/update", updated);
    assert.equal(updated.note, "not so rush");
    await ok("DELETE", `/draft-orders/${draft.id}?expectedVersion=${draft.version + 1}`);
    const deleted = only(await probe.collect(), "draft_orders/delete");
    assertMatchesSample("draft_orders/delete", deleted);
    assert.deepEqual(deleted, { id: Number(draft.legacyId) });
  });

  test("checkout bundles have the same line item group in Admin GraphQL and order deliveries", async () => {
    const mug = await ok("POST", "/products", { title: "Mug", handle: "mug" }, 201);
    const component = await ok("POST", `/products/${mug.id}/variants`, { priceMinor: 1000 }, 201);
    await ok("PUT", `/variants/${component.id}/stock`, { onHand: 10, reason: "received", expectedVersion: component.version });
    const bundle = await ok("POST", "/bundles", {
      title: "Mug pair", priceMinor: 3000, components: [{ productId: mug.id, quantity: 2 }],
    }, 201);
    const variant = bundle.variants[0];
    const product = await ok("GET", `/products/${bundle.product.id}`);
    await ok("PATCH", `/variants/${variant.id}`, { sku: "MUG-PAIR", expectedVersion: product.variants[0].version });
    const variantId = `gid://shopify/ProductVariant/${variant.legacyId}`;
    const customAttributes = [{ key: "Label", value: "Gift" }];
    const email = "bundle-buyer@example.com";
    stripe.taxAmount = 0;
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [
      { variant: { gid: variantId }, quantity: 2, attributes: customAttributes },
      { variant: shop.A, quantity: 1 },
    ], [], email);
    const completed = await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: shop.orgId, sessionId, amountTotal: Number(checkout.totalMinor), email,
      shipping: { amount: Number(checkout.shippingMinor) }, tax: { amount: 0 }, paymentIntent: "pi_whk_bundle",
    })));
    assert.equal(completed.status, 200);
    const deliveries = await probe.collect();
    const created = only(deliveries, "orders/create");

    const response = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": TOKEN },
      body: JSON.stringify({
        query: `query($id: ID!) { order(id: $id) { lineItems(first: 5) { nodes {
          id title lineItemGroup { id title quantity productId variantId variantSku customAttributes { key value } }
        } } } }`,
        variables: { id: created.admin_graphql_api_id },
      }),
    });
    assert.equal(response.status, 200);
    const graph = await response.json() as Json;
    assert.equal(graph.errors, undefined, JSON.stringify(graph.errors));
    const lines = graph.data.order.lineItems.nodes as Json[];
    assert.equal(lines.length, 2);
    const grouped = lines.find((line) => line.title === "Mug pair");
    const plain = lines.find((line) => line.title === "Tee");
    assert.ok(grouped && plain);
    assert.equal(plain.lineItemGroup, null);
    const groupId = grouped.id.replace("/LineItem/", "/LineItemGroup/");
    assert.deepEqual(grouped.lineItemGroup, { id: groupId, title: "Mug pair", quantity: 2, productId: `gid://shopify/Product/${bundle.product.legacyId}`, variantId, variantSku: "MUG-PAIR", customAttributes });

    await ok("PATCH", `/orders/${created.order_number}`, { note: "Packed together" });
    for (const body of [created, only(deliveries, "orders/paid"), only(await probe.collect(), "orders/updated")]) {
      const bundleLine = body.line_items.find((line: Json) => line.admin_graphql_api_id === grouped.id);
      const plainLine = body.line_items.find((line: Json) => line.admin_graphql_api_id === plain.id);
      assert.equal(bundleLine.sales_line_item_group_id, bundleLine.id);
      assert.equal(typeof bundleLine.sales_line_item_group_id, "number");
      assert.equal(plainLine.sales_line_item_group_id, null);
      assert.deepEqual(body.line_item_groups, [{ id: bundleLine.id, parent_line_item_id: bundleLine.id }]);
    }
  });
});
