// Native commit-time UUID webhook mode (`payloadFormat: "archway_v1"`):
//   - Subscription create/update/read with payloadFormat ("shopify" default | "archway_v1")
//   - Immutable commit-time snapshots on base.cm__outbox.snapshot for orders/paid, refunds/create, orders/cancelled
//   - Exact archway.commerce.event.v1 envelope & X-Archway-* / X-Archway-Signature-V2 headers
//   - Immutability proof: post-commit DB edits/refunds do NOT alter an already-queued commerce.order.paid snapshot
//   - Existing payloadFormat === "shopify" subscriptions remain 100% unchanged
//   - personalData: false redaction and customer erasure scrubbing of outbox.snapshot
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beginCheckout, deliver as deliverStripe, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { carts, orderLines, orders, outbox, refundLines, refunds, webhookDeliveries } from "../db/schema.ts";
import { placedShippingId, resolveOrderShippingLines, safeMinorAsNumber } from "./archway-v1.ts";
import { deliverWebhooks, signingSecret } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";
import { createKey } from "../governance/keys.ts";
import { withTx } from "../db/client.ts";
import { queueRequestRefundCreated } from "../orders/refund-webhook.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const WEBHOOK_KEY = "test-archway-v1-webhook-signing-key";

type CapturedDelivery = { url: string; headers: Record<string, string>; rawBody: string; body: Record<string, any> };

function verifySignatureV2(headers: Record<string, string>, rawBody: string, secret: string): void {
  const ts = headers["x-archway-timestamp"];
  const sig = headers["x-archway-signature-v2"];
  assert.ok(ts && /^\d+$/.test(ts), `expected unix seconds in x-archway-timestamp, got ${ts}`);
  const expected = `t=${ts},v1=${createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex")}`;
  assert.equal(sig, expected);
}

describe("native commit-time UUID webhooks (payloadFormat: archway_v1)", () => {
  let w: OrderWorld;
  let eventsConfig: EventsConfig;
  let received: CapturedDelivery[];

  before(async () => {
    received = [];
    eventsConfig = {
      key: WEBHOOK_KEY,
      allowInsecure: true,
      inline: false,
      fetch: async (input, init) => {
        const rawBody = String(init?.body ?? "");
        const headers: Record<string, string> = {};
        for (const [k, v] of new Headers(init?.headers).entries()) headers[k.toLowerCase()] = v;
        received.push({ url: String(input), headers, rawBody, body: JSON.parse(rawBody) });
        return new Response("ok", { status: 200 });
      },
    };
    w = await orderWorld("archv1wh", { stockA: 30, events: eventsConfig });
  });
  after(async () => { await w.done(); });

  const subscribe = (topic: string, callbackUrl: string, extra: Record<string, unknown> = {}) =>
    w.ok("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl, ...extra } }, 201);

  test("subscription CRUD defaults to shopify, supports archway_v1, validates invalid formats, and updates format cleanly", async () => {
    const defSub = (await subscribe("ORDERS_CREATE", "http://receiver.test/shopify-default")).webhookSubscription;
    assert.equal(defSub.payloadFormat, "shopify");

    const nativeSub = (await subscribe("commerce.order.paid", "http://receiver.test/native-crud", { payloadFormat: "archway_v1" })).webhookSubscription;
    assert.equal(nativeSub.payloadFormat, "archway_v1");
    assert.equal(nativeSub.topic, "ORDERS_PAID");

    const listed = await w.admin("GET", "/webhooks");
    assert.equal(listed.status, 200);
    assert.equal(listed.json.webhookSubscriptions.find((s: any) => s.uuid === nativeSub.uuid)?.payloadFormat, "archway_v1");
    assert.equal(listed.json.webhookSubscriptions.find((s: any) => s.uuid === defSub.uuid)?.payloadFormat, "shopify");

    const patched = await w.ok("PATCH", `/webhooks/${defSub.uuid}`, { webhookSubscription: { payloadFormat: "archway_v1" } });
    assert.equal(patched.webhookSubscription.payloadFormat, "archway_v1");

    const invalid = await w.admin("POST", "/webhooks", {
      topic: "orders/paid",
      webhookSubscription: { callbackUrl: "http://receiver.test/bad-fmt", payloadFormat: "unknown_v9" },
    });
    assert.equal(invalid.status, 400);

    // Unsupported topics cannot subscribe with payloadFormat: "archway_v1" (neither on POST nor on PATCH).
    const unsupportedCreate = await w.admin("POST", "/webhooks", {
      topic: "products/update",
      webhookSubscription: { callbackUrl: "http://receiver.test/unsupported-v1", payloadFormat: "archway_v1" },
    });
    assert.equal(unsupportedCreate.status, 400);
    const prodShopify = (await subscribe("products/update", "http://receiver.test/prod-shopify")).webhookSubscription;
    const unsupportedPatch = await w.admin("PATCH", `/webhooks/${prodShopify.uuid}`, {
      webhookSubscription: { payloadFormat: "archway_v1" },
    });
    assert.equal(unsupportedPatch.status, 400);
    await w.ok("DELETE", `/webhooks/${prodShopify.uuid}`, undefined);

    // Clean up subscriptions created for CRUD checks so they don't interfere with delivery tests.
    await w.ok("DELETE", `/webhooks/${defSub.uuid}`, undefined);
    await w.ok("DELETE", `/webhooks/${nativeSub.uuid}`, undefined);
  });

  test("delivers immutable commit-time snapshots for commerce.order.paid, commerce.order.refunded, and commerce.order.cancelled while keeping shopify format unchanged", async () => {
    const nativePaidUrl = "http://receiver.test/archway-v1/paid";
    const shopifyPaidUrl = "http://receiver.test/shopify/paid";
    const nativeRefundUrl = "http://receiver.test/archway-v1/refunded";
    const nativeCancelUrl = "http://receiver.test/archway-v1/cancelled";

    await subscribe("orders/paid", nativePaidUrl, { payloadFormat: "archway_v1" });
    await subscribe("orders/paid", shopifyPaidUrl, { payloadFormat: "shopify" });
    await subscribe("refunds/create", nativeRefundUrl, { payloadFormat: "archway_v1" });
    await subscribe("orders/cancelled", nativeCancelUrl, { payloadFormat: "archway_v1" });

    // 1) Create a checkout session with attributes & customer email, then pay it through Stripe.
    const sess = await w.ok("POST", "/checkout-sessions", {
      lines: [
        {
          variantId: w.shop.A.id,
          quantity: 3,
          attributes: [{ key: "inscription", value: "Original Inscription" }],
        },
      ],
      attributes: [{ key: "campaign", value: "spring-launch" }],
      customerEmail: "immutable@example.com",
    }, 201);
    const url = new URL(sess.checkoutSession.checkoutUrl);
    const token = url.pathname.split("/").pop()!;
    const key = url.searchParams.get("key")!;
    // Open checkout via HTTP GET so a Stripe session is created.
    const page = await w.app.request(`/checkouts/cn/${token}?key=${key}`);
    assert.equal(page.status, 200);
    const stripeSession = w.stripe.last();
    const checkoutId = String(stripeSession.params.metadata!.checkout_id!);
    const [cartRow] = await w.t.db.select().from(carts).where(and(eq(carts.orgId, w.shop.orgId), eq(carts.id, sess.checkoutSession.id)));
    assert.ok(cartRow);

    const paidEvent = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId,
      orgId: w.shop.orgId,
      sessionId: stripeSession.id,
      amountTotal: 6500, // 3 * 2000 + 500 shipping
      paymentStatus: "paid",
      email: "immutable@example.com",
      paymentIntent: "pi_archway_v1_paid_1",
    }));
    assert.equal((await deliverStripe(w.app, w.shop.orgId, paidEvent)).status, 200);

    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, stripeSession.id)));
    const [orderLine] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    assert.ok(order && orderLine);

    // IMMUTABILITY PROOF: Mutate the live order email, attributes & shippingMethod in Postgres BEFORE webhook delivery runs!
    await w.t.db.update(orders).set({
      email: "mutated-after-commit@example.com",
      attributes: [{ key: "campaign", value: "mutated" }],
      shippingMethod: { title: "Mutated Overnight", amountMinor: "9999", kind: "shipping" },
    }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));

    const secret = signingSecret(WEBHOOK_KEY, w.shop.orgId);
    const deliveryTime = new Date(Date.now() + 5_000);
    received.length = 0;
    await deliverWebhooks(w.t.db, eventsConfig, { now: deliveryTime });

    // Verify native archway_v1 commerce.order.paid delivery.
    const nativePaid = received.find((r) => r.url === nativePaidUrl);
    assert.ok(nativePaid, "expected archway_v1 delivery for orders/paid");
    assert.equal(nativePaid.headers["x-archway-topic"], "commerce.order.paid");
    assert.equal(nativePaid.headers["x-archway-org-id"], w.shop.orgId);
    assert.ok(nativePaid.headers["x-archway-event-id"]);
    assert.equal(nativePaid.headers["x-shopify-topic"], undefined);
    verifySignatureV2(nativePaid.headers, nativePaid.rawBody, secret);

    assert.equal(nativePaid.body.schema, "archway.commerce.event.v1");
    assert.equal(nativePaid.body.event_id, nativePaid.headers["x-archway-event-id"]);
    assert.equal(nativePaid.body.org_id, w.shop.orgId);
    assert.equal(nativePaid.body.topic, "commerce.order.paid");
    assert.ok(!Number.isNaN(Date.parse(nativePaid.body.occurred_at)));
    assert.equal(nativePaid.body.data.order_id, order.id);
    assert.equal(nativePaid.body.data.order_number, order.number);
    assert.equal(nativePaid.body.data.currency, "CAD");
    assert.equal(nativePaid.body.data.total_minor, 6500);
    // Commit-time immutability: email, attributes & shipping_lines reflect commit-time state, NOT the post-commit mutation!
    assert.equal(nativePaid.body.data.email, "immutable@example.com");
    assert.deepEqual(nativePaid.body.data.attributes, [{ key: "campaign", value: "spring-launch" }]);
    assert.equal(nativePaid.body.data.shipping_address?.address1, "1 Main St");
    assert.equal(nativePaid.body.data.shipping_lines.length, 1);
    assert.equal(nativePaid.body.data.shipping_lines[0].title, "Standard shipping");
    assert.equal(nativePaid.body.data.shipping_lines[0].code, "Standard shipping");
    assert.equal(nativePaid.body.data.shipping_lines[0].price_minor, 500);
    assert.equal(nativePaid.body.data.shipping_lines[0].discounted_price_minor, 500);
    assert.equal(nativePaid.body.data.lines.length, 1);
    assert.deepEqual(nativePaid.body.data.lines[0], {
      line_item_id: orderLine.id,
      product_id: orderLine.productId,
      variant_id: orderLine.variantId,
      sku: orderLine.sku,
      quantity: 3,
      unit_price_minor: 2000,
      discount_minor: 0,
      attributes: [{ key: "inscription", value: "Original Inscription" }],
    });

    // Verify Shopify-format subscription still received Shopify headers + Shopify REST payload untouched!
    const shopifyPaid = received.find((r) => r.url === shopifyPaidUrl);
    assert.ok(shopifyPaid, "expected shopify-format delivery for orders/paid");
    assert.equal(shopifyPaid.headers["x-shopify-topic"], "orders/paid");
    assert.ok(shopifyPaid.headers["x-shopify-hmac-sha256"]);
    assert.equal(shopifyPaid.headers["x-archway-signature-v2"], undefined);
    assert.equal(shopifyPaid.body.order_number, order.number);

    // 2) Partial NO_RESTOCK refund of 1 unit -> commerce.order.refunded snapshot with exact printable quantity semantics!
    received.length = 0;
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLine.id, quantity: 1, restockType: "NO_RESTOCK" }],
      reason: "Partial print defect",
    }, 201);
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(deliveryTime.getTime() + 5_000) });

    const nativeNoRestock = received.find((r) => r.url === nativeRefundUrl);
    assert.ok(nativeNoRestock, "expected archway_v1 delivery for NO_RESTOCK refund");
    assert.equal(nativeNoRestock.headers["x-archway-topic"], "commerce.order.refunded");
    verifySignatureV2(nativeNoRestock.headers, nativeNoRestock.rawBody, secret);
    assert.equal(nativeNoRestock.body.schema, "archway.commerce.event.v1");
    assert.equal(nativeNoRestock.body.topic, "commerce.order.refunded");
    assert.equal(nativeNoRestock.body.data.order_id, order.id);
    assert.ok(nativeNoRestock.body.data.refund_id);
    assert.equal(nativeNoRestock.body.data.currency, "CAD");
    assert.equal(nativeNoRestock.body.data.amount_minor, 2000);
    assert.deepEqual(nativeNoRestock.body.data.lines, [
      {
        line_item_id: orderLine.id,
        quantity: 1,
        restock_type: "NO_RESTOCK",
        current_quantity: 2,
        remaining_printable_quantity: 2,
      },
    ]);

    // 3) Partial CANCEL refund of 1 more unit -> remaining_printable_quantity drops to 1!
    received.length = 0;
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLine.id, quantity: 1, restockType: "CANCEL" }],
      reason: "Customer cancelled one copy",
    }, 201);
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(deliveryTime.getTime() + 10_000) });

    const nativeCancelRefund = received.find((r) => r.url === nativeRefundUrl);
    assert.ok(nativeCancelRefund, "expected archway_v1 delivery for CANCEL refund");
    assert.deepEqual(nativeCancelRefund.body.data.lines, [
      {
        line_item_id: orderLine.id,
        quantity: 1,
        restock_type: "CANCEL",
        current_quantity: 1,
        remaining_printable_quantity: 1,
      },
    ]);

    // 4) Cancel the order -> commerce.order.cancelled commit-time snapshot.
    received.length = 0;
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "ops" });
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(deliveryTime.getTime() + 15_000) });

    const nativeCancelled = received.find((r) => r.url === nativeCancelUrl);
    assert.ok(nativeCancelled, "expected archway_v1 delivery for orders/cancelled");
    assert.equal(nativeCancelled.headers["x-archway-topic"], "commerce.order.cancelled");
    verifySignatureV2(nativeCancelled.headers, nativeCancelled.rawBody, secret);
    assert.equal(nativeCancelled.body.schema, "archway.commerce.event.v1");
    assert.equal(nativeCancelled.body.topic, "commerce.order.cancelled");
    assert.equal(nativeCancelled.body.data.order_id, order.id);
    assert.equal(nativeCancelled.body.data.reason, "customer");
    assert.ok(!Number.isNaN(Date.parse(nativeCancelled.body.data.cancelled_at)));
  });

  test("redacts personal fields on archway_v1 when personalData is false and scrubs outbox.snapshot on customer erasure", async () => {
    const noPiiUrl = "http://receiver.test/archway-v1/no-pii";
    const sub = (await subscribe("orders/paid", noPiiUrl, { payloadFormat: "archway_v1" })).webhookSubscription;
    await w.ok("PATCH", `/webhooks/${sub.uuid}`, { webhookSubscription: { personalData: false } });

    const started = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }], [], "erase-me@example.com");
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id,
      orgId: w.shop.orgId,
      sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor),
      paymentStatus: "paid",
      email: "erase-me@example.com",
      paymentIntent: "pi_archway_v1_erase",
    }));
    assert.equal((await deliverStripe(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));

    received.length = 0;
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(Date.now() + 25_000) });
    const delivered = received.find((r) => r.url === noPiiUrl);
    assert.ok(delivered);
    assert.equal(delivered.body.data.order_id, order.id);
    assert.equal(delivered.body.data.email, null);
    assert.equal(delivered.body.data.shipping_address, null);
    assert.ok(Array.isArray(delivered.body.data.shipping_lines));
    assert.equal(delivered.body.data.shipping_lines[0]?.title, "Standard shipping");
    assert.equal(delivered.body.data.shipping_lines[0]?.price_minor, 500);
    assert.equal(JSON.stringify(delivered.body).includes("erase-me@example.com"), false);
    assert.equal(JSON.stringify(delivered.body).includes("1 Main St"), false);

    // Fulfill & redact customer -> outbox.snapshot must be scrubbed too.
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await w.ok("POST", `/customers/${order.customerId}/privacy/redact`, { by: "privacy-officer", reason: "erasure request" });

    const outboxRows = await w.t.db.select({ snapshot: outbox.snapshot }).from(outbox)
      .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "orders/paid")));
    const matching = outboxRows.filter((r) => r.snapshot && (r.snapshot as Record<string, unknown>).order_id === order.id);
    assert.ok(matching.length >= 1);
    assert.equal(JSON.stringify(matching).includes("erase-me@example.com"), false);
    assert.equal(JSON.stringify(matching).includes("1 Main St"), false);
    void createKey;
  });

  test("fails closed when archway_v1 outbox snapshot is null, sends native test notifications with redaction, and validates safeMinorAsNumber", async () => {
    // safeMinorAsNumber bounds checks.
    assert.equal(safeMinorAsNumber(0n), 0);
    assert.equal(safeMinorAsNumber(12345n), 12345);
    assert.equal(safeMinorAsNumber(-50n, { allowNegative: true }), -50);
    assert.throws(() => safeMinorAsNumber(-1n), RangeError);
    assert.throws(() => safeMinorAsNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n), RangeError);

    const failClosedUrl = "http://receiver.test/archway-v1/fail-closed";
    const sub = (await subscribe("orders/paid", failClosedUrl, { payloadFormat: "archway_v1" })).webhookSubscription;

    // 1) Test notification sends native archway_v1 sample (NOT Shopify SAMPLES shape), signed with X-Archway-Signature-V2.
    const secret = signingSecret(WEBHOOK_KEY, w.shop.orgId);
    received.length = 0;
    const testRes = await w.ok("POST", `/webhooks/${sub.uuid}/test`, {});
    assert.equal(testRes.sent, true);
    assert.equal(testRes.topic, "commerce.order.paid");
    const sampleHit = received.find((r) => r.url === failClosedUrl);
    assert.ok(sampleHit);
    verifySignatureV2(sampleHit.headers, sampleHit.rawBody, secret);
    assert.equal(sampleHit.body.schema, "archway.commerce.event.v1");
    assert.equal(sampleHit.body.topic, "commerce.order.paid");
    assert.equal(typeof sampleHit.body.data.order_id, "string");
    assert.equal(typeof sampleHit.body.data.total_minor, "number");
    assert.equal(sampleHit.body.data.email, "customer@example.com");
    assert.deepEqual(sampleHit.body.data.shipping_lines, [{
      title: "Standard",
      code: "Standard",
      kind: "shipping",
      rate_id: "00000000-0000-7000-8000-000000000006",
      price_minor: 500,
      discounted_price_minor: 500,
    }]);
    assert.ok(Array.isArray(sampleHit.body.data.lines));
    assert.equal(sampleHit.body.data.admin_graphql_api_id, undefined, "must not emit Shopify SAMPLES payload");

    // With personalData: false, test notification strips email, shipping_address, and attributes while preserving non-PII shipping_lines.
    await w.ok("PATCH", `/webhooks/${sub.uuid}`, { webhookSubscription: { personalData: false } });
    received.length = 0;
    await w.ok("POST", `/webhooks/${sub.uuid}/test`, {});
    const redactedSample = received.find((r) => r.url === failClosedUrl);
    assert.ok(redactedSample);
    assert.equal(redactedSample.body.data.email, null);
    assert.equal(redactedSample.body.data.shipping_address, null);
    assert.deepEqual(redactedSample.body.data.shipping_lines, [{
      title: "Standard",
      code: "Standard",
      kind: "shipping",
      rate_id: "00000000-0000-7000-8000-000000000006",
      price_minor: 500,
      discounted_price_minor: 500,
    }]);
    assert.equal(redactedSample.body.data.attributes, null);
    assert.equal(redactedSample.body.data.lines[0].attributes, null);

    // 2) Missing commit-time snapshot (snapshot === null) MUST fail closed (0 HTTP requests, render_failed recorded).
    const missingOutboxId = randomUUIDv7();
    await w.t.db.insert(outbox).values({
      orgId: w.shop.orgId,
      id: missingOutboxId,
      topic: "orders/paid",
      payload: { internal_only_secret: "must-not-leak" },
      snapshot: null,
      createdAt: new Date(Date.now() + 30_000),
    });
    received.length = 0;
    const drain = await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(Date.now() + 35_000) });
    assert.ok(drain.failed >= 1);
    assert.equal(received.some((r) => r.url === failClosedUrl), false, "missing snapshot must NEVER send an HTTP request");
    const [deliveryRow] = await w.t.db.select().from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.orgId, w.shop.orgId), eq(webhookDeliveries.subscriptionId, sub.uuid), eq(webhookDeliveries.outboxId, missingOutboxId)));
    assert.equal(deliveryRow?.firstResponseCategory, "render_failed");
    assert.match(deliveryRow?.lastError ?? "", /snapshot/i);

    await w.ok("DELETE", `/webhooks/${sub.uuid}`, undefined);
  });

  test("buildOrderSnapshot reflects edited quantities, edit-added lines, omitted qty-0 lines, and edited total on mark_as_paid; queueRequestRefundCreated re-reads concurrent cancel", async () => {
    const editedUrl = "http://receiver.test/archway-v1/edited-paid";
    const sub = (await subscribe("orders/paid", editedUrl, { payloadFormat: "archway_v1" })).webhookSubscription;

    // Create a pending manual-payment order via draft-order complete (paymentPending: true).
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "edited-buyer@example.com",
      lines: [
        { variantId: w.shop.A.id, quantity: 2, priceMinor: 2000 },
        { variantId: w.shop.B.id, quantity: 1, priceMinor: 1000 },
      ],
      shipping: { title: "Standard shipping", priceMinor: 500 },
    }, 201);
    const completed = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, {
      expectedVersion: draftOrder.version,
      paymentPending: true,
    }, 201);
    const [order] = await w.t.db.select().from(orders)
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, completed.order.id)));
    const origLines = await w.t.db.select().from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    const lineA = origLines.find((l) => l.variantId === w.shop.A.id)!;
    const lineB = origLines.find((l) => l.variantId === w.shop.B.id)!;

    // Edit the order: reduce A from 2->1, zero out B (1->0), and add a new variant ($7.50).
    const rushProd = await w.ok("POST", "/products", {
      title: "Rush Handling",
      handle: "rush-handling-edit",
      status: "active",
      variants: [{ priceMinor: 750, sku: "RUSH-750", inventoryTracked: false }],
    }, 201);
    await w.ok("POST", `/orders/${order.number}/edits`, {
      by: "ops",
      note: "adjust before payment",
      changes: [
        { op: "set_quantity", lineId: lineA.id, quantity: 1 },
        { op: "set_quantity", lineId: lineB.id, quantity: 0 },
        { op: "add", variantId: rushProd.variants[0], quantity: 1 },
      ],
    }, 201);
    // Also edit shipping on the pending order before marking it paid: update placed shipping to Expedited ($15.00) and add Courier Fee ($3.00).
    const editSess = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ops" }, 201)).calculatedOrder;
    await w.ok("PATCH", `/edit-sessions/${editSess.id}/shipping-lines/${placedShippingId(order.id)}`, {
      title: "Expedited",
      price: { amount: "15.00", currencyCode: "CAD" },
    });
    await w.ok("POST", `/edit-sessions/${editSess.id}/shipping-lines`, {
      title: "Priority Handling",
      price: { amount: "3.00", currencyCode: "CAD" },
    }, 201);
    await w.ok("POST", `/edit-sessions/${editSess.id}/commit`, {
      by: "ops",
      staffNote: "upgrade shipping before payment",
      collectBalance: "later",
    }, 201);

    // Mark as paid: expected total = 2000 (1x A) + 750 (Rush Handling) + 1500 (Expedited) + 300 (Priority Handling) = 4550.
    await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });

    received.length = 0;
    await deliverWebhooks(w.t.db, eventsConfig, { now: new Date(Date.now() + 45_000) });
    const paidHit = received.find((r) => r.url === editedUrl);
    assert.ok(paidHit, "expected commerce.order.paid after mark-paid");
    assert.equal(paidHit.body.data.total_minor, 4550);
    assert.deepEqual(paidHit.body.data.shipping_lines, [
      { title: "Expedited", code: "Expedited", kind: null, rate_id: null, price_minor: 1500, discounted_price_minor: 1500 },
      { title: "Priority Handling", code: "Priority Handling", kind: null, rate_id: null, price_minor: 300, discounted_price_minor: 300 },
    ]);
    const snapLines = paidHit.body.data.lines as Array<Record<string, any>>;
    assert.equal(snapLines.length, 2, "qty-0 line must be omitted and edit-added line must be included");
    assert.equal(snapLines.find((l) => l.line_item_id === lineA.id)?.quantity, 1);
    assert.equal(snapLines.find((l) => l.line_item_id === lineB.id), undefined, "line edited to qty 0 must be omitted");
    const addedLine = snapLines.find((l) => l.line_item_id !== lineA.id);
    assert.ok(addedLine);
    assert.equal(addedLine.quantity, 1);
    assert.equal(addedLine.unit_price_minor, 750);

    // Verify queueRequestRefundCreated re-reads fresh order status inside committing tx (catching a concurrent cancel).
    const staleOpenOrder = { ...order, status: "open" as const };
    await w.t.db.update(orders).set({ status: "cancelled", cancelledAt: new Date(), cancelReason: "customer" })
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    const reqRefundId = randomUUIDv7();
    await withTx(w.t.db, async (tx) => {
      await tx.insert(refunds).values({
        orgId: w.shop.orgId,
        id: reqRefundId,
        orderId: order.id,
        amountMinor: 2000n,
        status: "succeeded",
        reason: "concurrent cancel check",
      });
      await tx.insert(refundLines).values({
        orgId: w.shop.orgId,
        orderId: order.id,
        refundId: reqRefundId,
        orderLineId: lineA.id,
        quantity: 1,
        restockType: "NO_RESTOCK",
        amountMinor: 2000n,
      });
      await queueRequestRefundCreated(tx, staleOpenOrder, reqRefundId);
    });
    const refundOutbox = await w.t.db.select().from(outbox)
      .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "refunds/create")));
    const matchedRefund = refundOutbox.find((r) => (r.snapshot as Record<string, any> | null)?.refund_id === reqRefundId);
    assert.ok(matchedRefund?.snapshot);
    assert.equal((matchedRefund.snapshot as Record<string, any>).lines[0].remaining_printable_quantity, 0);

    // Imported cancelled order with liveEvents: true also records outbox.snapshot via queueOrderCancelled.
    const imp = await w.ok("POST", "/orders/import", {
      liveEvents: true,
      sourceIdentifier: "shopify-cancelled-snap-1",
      name: "#9901",
      email: "imported-cancel@example.com",
      currency: "CAD",
      processedAt: new Date().toISOString(),
      cancelledAt: new Date().toISOString(),
      financialStatus: "REFUNDED",
      lineItems: [{ title: "Imported Tee", quantity: 1, priceMinor: 1500, sku: "IMP-1" }],
      totalMinor: 1500,
    }, 201);
    const cancelRows = await w.t.db.select().from(outbox)
      .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "orders/cancelled")));
    const impCancel = cancelRows.find((r) => (r.snapshot as Record<string, any> | null)?.order_id === imp.id);
    assert.ok(impCancel?.snapshot, "imported cancelled order must record commit-time snapshot on outbox");

    await w.ok("DELETE", `/webhooks/${sub.uuid}`, undefined);
  });

  test("resolveOrderShippingLines covers zero-shipping digital orders, shipping discounts, title-only tax-inclusive rename, and remove_shipping edits", () => {
    const baseOrder = {
      id: "0194b1a0-0000-7000-8000-000000000777",
      source: null,
      taxesIncluded: false,
      shippingMinor: 0n,
      shippingTaxMinor: 0n,
      discountMinor: 0n,
      shippingMethod: null,
      shopifyHistory: null,
    } as unknown as typeof orders.$inferSelect;

    // Digital / no-shipping order emits [].
    assert.deepEqual(resolveOrderShippingLines(baseOrder), []);

    // Paid shipping with null shippingMethod still emits a line so downstream never misses a paid rate.
    assert.deepEqual(resolveOrderShippingLines({ ...baseOrder, shippingMinor: 899n }), [{
      title: null,
      code: null,
      kind: null,
      rate_id: null,
      price_minor: 899,
      discounted_price_minor: 899,
    }]);

    // Imported Shopify order with shippingDiscountMinor preserves list price_minor and net discounted_price_minor.
    const discountedOrder = {
      ...baseOrder,
      source: "shopify",
      shippingMinor: 500n,
      shippingMethod: { title: "Expedited", code: "EXP", kind: "shipping", rateId: "rate-exp-1" },
      shopifyHistory: { shippingDiscountMinor: 500 },
    } as unknown as typeof orders.$inferSelect;
    assert.deepEqual(resolveOrderShippingLines(discountedOrder), [{
      title: "Expedited",
      code: "EXP",
      kind: "shipping",
      rate_id: "rate-exp-1",
      price_minor: 1000,
      discounted_price_minor: 500,
    }]);

    // Title-only update_shipping on a tax-inclusive order preserves gross shipping price_minor.
    const taxInclOrder = {
      ...baseOrder,
      taxesIncluded: true,
      shippingMinor: 900n,
      shippingTaxMinor: 100n,
      shippingMethod: { title: "Standard", kind: "shipping", rateId: "rate-std-1" },
    } as unknown as typeof orders.$inferSelect;
    assert.deepEqual(
      resolveOrderShippingLines(taxInclOrder, [{
        op: "update_shipping",
        shippingLineId: placedShippingId(baseOrder.id),
        title: "Expedited",
        fromPriceMinor: "900",
        toPriceMinor: "900",
      }]),
      [{
        title: "Expedited",
        code: "Expedited",
        kind: null,
        rate_id: null,
        price_minor: 1000,
        discounted_price_minor: 1000,
      }],
    );

    // remove_shipping edit removes the placed shipping line cleanly.
    assert.deepEqual(
      resolveOrderShippingLines(discountedOrder, [{
        op: "remove_shipping",
        shippingLineId: placedShippingId(baseOrder.id),
        title: "Expedited",
        fromPriceMinor: "1000",
        toPriceMinor: null,
      }]),
      [],
    );
  });
});
