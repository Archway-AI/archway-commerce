// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// Exchanges and per-shop return policy end-to-end tests:
// Covers paid-order -> return -> exchange (higher-priced via saved PaymentIntent and via payment link + Stripe webhook,
// lower-priced via governed refund, and even/discounted swap), stock reservation on approve, dedicated new fulfilment order,
// order timeline and ledgers on both sides, return policy rules (window, final sale field + tags, restocking & shipping fees),
// governance levels, idempotency, and zero DB invariant violations.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { writeCart } from "../cart/cart.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import {
  FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, levelOf, seedShop, sessionObject, stripeEvent, testDatabase,
} from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { checkouts, fulfillmentOrders, inventoryAdjustments, orders, products, returnSettlements } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

const TOKEN = testKey("ret-exchanges-admin-token");
type Json = Record<string, any>;

describe("new return, exchange and policy actions are governed", () => {
  test("actions registered with expected levels, movesMoney flags, and executors", () => {
    const stripe = new FakeStripe();
    const executors = buildExecutors({ stripe });
    assert.equal(ACTIONS["cm.return.create"].movesMoney, false);
    assert.equal(DEFAULT_RULES["cm.return.create"].level, 1);
    assert.equal(typeof executors["cm.return.create"], "function");

    assert.equal(ACTIONS["cm.return_policy.set"].movesMoney, false);
    assert.equal(DEFAULT_RULES["cm.return_policy.set"].level, 1);
    assert.equal(typeof executors["cm.return_policy.set"], "function");

    assert.equal(ACTIONS["cm.return.settle_exchange"].movesMoney, true);
    assert.equal(DEFAULT_RULES["cm.return.settle_exchange"].level, 2);
    assert.deepEqual(DEFAULT_RULES["cm.return.settle_exchange"].over, { above: 4999, level: 1 });
    assert.equal(typeof executors["cm.return.settle_exchange"], "function");

    const noStripeExecutors = buildExecutors({});
    assert.equal(noStripeExecutors["cm.return.settle_exchange"], undefined, "money action requires Stripe");
  });
});

describe("exchanges and return policy through the real app", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let restoreLog: () => void;
  let agent: string;
  let seq = 0;

  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, who: string = TOKEN) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method,
      headers: { authorization: `Bearer ${who}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const ok = async (method: string, path: string, body?: unknown, status = 200, headers: Record<string, string> = {}) => {
    const res = await call(method, path, body, headers);
    assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(res.json)}`);
    return res.json;
  };

  async function placePaidOrder(opts: { a?: number; b?: number; savedCard?: boolean } = {}) {
    const i = ++seq;
    const lines = [
      ...(opts.a ? [{ variant: shop.A, quantity: opts.a }] : []),
      ...(opts.b ? [{ variant: shop.B, quantity: opts.b }] : []),
    ];
    const c = await beginCheckout(app as unknown as Hono, shop, stripe, lines, [], `exch${i}@example.com`);
    const pi = `pi_test_exch_orig_${i}`;
    if (opts.savedCard) stripe.savedPaymentMethods.set(pi, { customer: `cus_test_${i}`, payment_method: `pm_test_${i}` });
    const ev = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi,
    }));
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, ev)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    const { rows: items } = await t.pool.query<{ id: string; variant_id: string; quantity: number }>(
      "select id, variant_id, quantity from base.cm__order_lines where order_id = $1", [order.id],
    );
    const byVariant = new Map(items.map((l) => [l.variant_id, l.id]));
    return { order, pi, lineA: byVariant.get(shop.A.id), lineB: byVariant.get(shop.B.id) };
  }

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("ret_exch");
    shop = await seedShop(t.db, { stockA: 50, stockB: 50 });
    await seedKey(t.db, shop.orgId, TOKEN);
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    agent = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Exchange bot", onBehalfOf: staff.id })).key;
  });
  after(async () => { restoreLog(); await t.drop(); });

  test("a line refunded before the exchange cannot be exchanged for credit", async () => {
    const { order, lineA } = await placePaidOrder({ a: 1 });
    const path = `/orders/${order.number}`;
    await ok("POST", `${path}/fulfillments`, {}, 201);
    await ok("POST", `${path}/refunds`, { refundLineItems: [{ lineItemId: lineA, quantity: 1 }] }, 201);
    const before = await levelOf(t.db, shop.orgId, shop.B.id);
    const exchange = await call("POST", `${path}/returns/create`, {
      returnLineItems: [{ lineItemId: lineA, quantity: 1 }],
      exchangeLineItems: [{ variantId: shop.B.id, quantity: 2 }],
    });
    assert.equal(exchange.status, 409);
    assert.deepEqual(await levelOf(t.db, shop.orgId, shop.B.id), before);
  });

  test.skip("the refund page cannot refund a line after an even exchange ships", async () => {
    const { order, lineA } = await placePaidOrder({ a: 1 });
    const path = `/orders/${order.number}`;
    await ok("POST", `${path}/fulfillments`, {}, 201);
    await ok("POST", `${path}/returns/create`, {
      returnLineItems: [{ lineItemId: lineA, quantity: 1 }],
      exchangeLineItems: [{ variantId: shop.B.id, quantity: 2 }],
    }, 201);
    await ok("POST", `${path}/fulfillments`, {}, 201);
    const body = { refundLineItems: [{ lineItemId: lineA, quantity: 1 }] };
    assert.equal((await call("POST", `${path}/refunds/suggest`, body)).status, 409);
    assert.equal((await call("POST", `${path}/refunds`, body)).status, 409);
  });

  test("a gift-card refund still counts for exchanges when Stripe refuses its share", async () => {
    const code = "EXCHANGEGIFT0001";
    await t.db.transaction((tx) => issueGiftCard(tx, shop.orgId, {
      initialMinor: 500, currency: "CAD", codeSha256: codeHash(code), lastCharacters: "0001", expiresAt: null, note: null,
    }, "test", randomUUID()));
    const { cart } = await writeCart(shop.ctx, {
      kind: "create", input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], giftCardCodes: [code] },
    });
    assert.ok(cart);
    const started = await app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.ok([200, 303].includes(started.status));
    const [checkout] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, cart.cart.id)));
    assert.ok(checkout.totalMinor !== null);
    const pi = "pi_test_exchange_split_gift";
    const completed = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId: shop.orgId, sessionId: checkout.stripeSessionId!,
      amountTotal: Number(checkout.totalMinor - checkout.giftCardMinor), paymentIntent: pi,
    }));
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, completed)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    const { rows: [{ id: lineA }] } = await t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [shop.orgId, order.id]);
    const path = `/orders/${order.number}`;
    await ok("POST", `${path}/fulfillments`, {}, 201);
    stripe.refundFault = "rejected";
    assert.equal((await call("POST", `${path}/refunds`, { refundLineItems: [{ lineItemId: lineA, quantity: 1 }] })).status, 409);
    const [current] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.id, order.id)));
    assert.equal(current.refundedMinor, 500n);
    assert.equal((await call("POST", `${path}/returns/create`, {
      returnLineItems: [{ lineItemId: lineA, quantity: 1 }],
      exchangeLineItems: [{ variantId: shop.B.id, quantity: 2 }],
    })).status, 409);
  });

  test("an earlier partial refund leaves the other unit eligible for a return refund", async () => {
    const { order, lineA } = await placePaidOrder({ a: 2 });
    const path = `/orders/${order.number}`;
    await ok("POST", `${path}/fulfillments`, {}, 201);
    await ok("POST", `${path}/refunds`, { refundLineItems: [{ lineItemId: lineA, quantity: 1 }] }, 201);
    const { return: ret } = await ok("POST", `${path}/returns/create`, {
      returnLineItems: [{ lineItemId: lineA, quantity: 1 }],
    }, 201);
    await ok("POST", `/returns/${ret.id}/receive`, {
      expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }],
    });
    const detail = await ok("GET", `/returns/${ret.id}`);
    assert.equal(detail.refund.refundableMinor, "2000");
  });

  test("the direct refund cap still deducts return fees from the remaining credit", async () => {
    const { order, lineA } = await placePaidOrder({ a: 2 });
    const path = `/orders/${order.number}`;
    await ok("POST", `${path}/fulfillments`, {}, 201);
    const { return: ret } = await ok("POST", `${path}/returns/create`, {
      returnLineItems: [{ lineItemId: lineA, quantity: 2, restockingFee: { percentage: 20 } }],
      returnShippingFee: { amountMinor: 300 },
    }, 201);
    await ok("POST", `${path}/refunds`, { refundLineItems: [{ lineItemId: lineA, quantity: 1 }] }, 201);
    await ok("POST", `/returns/${ret.id}/receive`, {
      expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 2 }],
    });
    const detail = await ok("GET", `/returns/${ret.id}`);
    assert.equal(detail.refund.restockingFeeMinor, "800");
    assert.equal(detail.refund.returnShippingFeeMinor, "300");
    assert.equal(detail.refund.refundableMinor, "900");
  });

  test.skip("paid-order -> return -> exchange (upgrade): reserves stock on approve, ships new fulfilment order, charges saved Stripe method, records ledgers & timeline", async () => {
    const { order, lineB } = await placePaidOrder({ b: 1, savedCard: true });
    // Ship original order first so original fulfilment order is closed.
    await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const beforeA = await levelOf(t.db, shop.orgId, shop.A.id);
    const beforeB = await levelOf(t.db, shop.orgId, shop.B.id);

    // Request exchange: returning 1 × B ($10) for 1 × A ($20) -> net difference = +$10 (1000 minor).
    const requested = await ok("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: lineB!, quantity: 1, returnReason: "SIZE_TOO_SMALL", customerNote: "Need upgrade" }],
      exchangeLineItems: [{ variantId: shop.A.gid, quantity: 1 }],
      note: "Exchange for Small",
    }, 201);
    const ret = requested.return;
    assert.equal(ret.status, "REQUESTED");
    assert.equal(ret.isExchange, true);
    assert.equal(ret.financialSummary.returnValueMinor, "1000");
    assert.equal(ret.financialSummary.exchangeTotalMinor, "2000");
    assert.equal(ret.financialSummary.netDifferenceMinor, "1000");
    assert.equal(ret.exchangeLineItems[0].stockReservedAt, null, "stock not reserved before approval");
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).committed, beforeA.committed);

    // Approve: reserves stock of A, creates exchange order line + dedicated new fulfilment order.
    const approved = await ok("POST", `/returns/${ret.id}/approve`, {});
    assert.equal(approved.return.status, "OPEN");
    assert.ok(approved.return.exchangeLineItems[0].stockReservedAt, "stock reserved on approval");
    assert.ok(approved.return.exchangeLineItems[0].orderLineId);
    assert.ok(approved.return.exchangeLineItems[0].fulfillmentOrderId);

    const afterApproveA = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.equal(afterApproveA.committed, beforeA.committed + 1, "exchange variant stock committed");
    const fos = await t.db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, shop.orgId), eq(fulfillmentOrders.orderId, order.id)));
    assert.equal(fos.length, 2, "original fulfilment order + new exchange fulfilment order");
    const exFo = fos.find((f) => f.returnId === ret.id)!;
    assert.equal(exFo.status, "open");

    // Settle the $10 price difference using saved payment method (idempotent).
    const key = { "idempotency-key": `settle-${randomUUID()}` };
    const settled = await ok("POST", `/returns/${ret.id}/settle`, { mode: "auto" }, 201, key);
    const replayed = await ok("POST", `/returns/${ret.id}/settle`, { mode: "auto" }, 201, key);
    assert.equal(settled.settlement.id, replayed.settlement.id, "idempotent replay");
    assert.equal(settled.settlement.direction, "charge");
    assert.equal(settled.settlement.method, "saved_payment_method");
    assert.equal(settled.settlement.status, "succeeded");
    assert.equal(settled.settlement.amountMinor, "1000");
    assert.equal(stripe.exchangePaymentIntentCalls.length, 1);
    assert.equal(stripe.exchangePaymentIntentCalls[0].params.amount, 1000);
    assert.equal(stripe.exchangePaymentIntentCalls[0].params.off_session, true);
    assert.equal(stripe.exchangePaymentIntentCalls[0].params.confirm, true);

    // Ship the exchange fulfilment order!
    const shipped = await ok("POST", `/orders/${order.number}/fulfillments`, {
      trackingCompany: "UPS", trackingNumber: "1ZEXCHANGE1",
    }, 201);
    assert.equal(shipped.fulfillment.fulfillmentOrderId, exFo.id, "fulfilment attached to new exchange fulfilment order");
    const afterShipA = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.equal(afterShipA.onHand, beforeA.onHand - 1);
    assert.equal(afterShipA.committed, beforeA.committed);

    // Receive and restock the returned item B, then close.
    const rliId = approved.return.returnLineItems[0].id;
    const rec = await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.return.version, returnLineItems: [{ returnLineItemId: rliId, quantity: 1 }] });
    await ok("POST", `/returns/${ret.id}/restock`, { expectedVersion: rec.return.version, returnLineItems: [{ returnLineItemId: rliId, quantity: 1 }] });
    assert.equal((await levelOf(t.db, shop.orgId, shop.B.id)).onHand, beforeB.onHand + 1);
    await ok("POST", `/returns/${ret.id}/close`, {});

    // Check ledgers and order timeline record both sides.
    const orderDetail = await ok("GET", `/orders/${order.number}`);
    assert.equal(orderDetail.order.fulfillmentStatus, "fulfilled");
    assert.equal(orderDetail.fulfillmentOrders.length, 2);
    assert.equal(orderDetail.returns.length, 1);
    assert.ok(orderDetail.timeline.some((e: Json) => e.kind === "exchange" && e.title.includes("approved")));
    assert.ok(orderDetail.timeline.some((e: Json) => e.kind === "exchange_payment" && e.title.includes("succeeded")));
    const adj = await t.db.select().from(inventoryAdjustments).where(and(eq(inventoryAdjustments.orgId, shop.orgId), eq(inventoryAdjustments.refType, "return_exchange")));
    assert.ok(adj.length >= 1, "inventory ledger recorded exchange reservation");
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test.skip("paid-order -> return -> exchange (payment link fallback + Stripe webhook settlement)", async () => {
    const { order, lineB } = await placePaidOrder({ b: 1, savedCard: false });
    await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);

    // Use returnCreate (directly OPEN) for upgrading B ($10) -> A ($20).
    const created = await ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: lineB!, quantity: 1, returnReason: "COLOR" }],
      exchangeLineItems: [{ variantId: shop.A.id, quantity: 1 }],
    }, 201);
    const ret = created.return;
    assert.equal(ret.status, "OPEN");
    assert.equal(ret.financialSummary.netDifferenceMinor, "1000");

    // No saved payment method -> auto falls back to payment_link.
    const settled = await ok("POST", `/returns/${ret.id}/settle`, { mode: "auto" }, 201);
    assert.equal(settled.settlement.method, "payment_link");
    assert.equal(settled.settlement.status, "pending");
    assert.ok(settled.paymentUrl && settled.paymentUrl.startsWith("https://checkout.stripe.test/"));

    // Shopper pays the Stripe Checkout link -> Stripe delivers checkout.session.completed webhook.
    const sessionId = settled.settlement.stripeCheckoutSessionId;
    const ev = stripeEvent("checkout.session.completed", {
      id: sessionId,
      object: "checkout.session",
      payment_status: "paid",
      amount_total: 1000,
      currency: "cad",
      payment_intent: "pi_test_link_paid_1",
      metadata: { org_id: shop.orgId, order_id: order.id, return_id: ret.id, return_settlement_id: settled.settlement.id, env: "test", host: "archway.test" },
    });
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, ev)).status, 200);
    // Replay webhook: idempotent!
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, ev)).status, 200);

    const after = await ok("GET", `/returns/${ret.id}`);
    assert.equal(after.settlements[0].status, "succeeded");
    assert.equal(after.settlements[0].stripePaymentIntentId, "pi_test_link_paid_1");
    assert.equal(after.financialSummary.balanceDueMinor, "0");
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  /** An open exchange return that owes $10: B ($10) swapped for A ($20), on an order paid with a saved card. */
  async function openUpgrade(savedCard = true, exchangeQuantity = 1) {
    const { order, lineB } = await placePaidOrder({ b: 1, savedCard });
    await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const created = await ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: lineB!, quantity: 1, returnReason: "COLOR" }],
      exchangeLineItems: [{ variantId: shop.A.id, quantity: exchangeQuantity }],
    }, 201);
    assert.equal(created.return.financialSummary.netDifferenceMinor, String(2000 * exchangeQuantity - 1000));
    return { order, ret: created.return };
  }
  const chargesOn = async (returnId: string) =>
    (await t.db.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, shop.orgId), eq(returnSettlements.returnId, returnId), eq(returnSettlements.direction, "charge"))));

  test.skip("VRET HIGH 3: two settle requests at once charge the exchange balance once", async () => {
    const { ret } = await openUpgrade();
    const before = stripe.exchangePaymentIntentCalls.length;
    const [a, b] = await Promise.all([
      call("POST", `/returns/${ret.id}/settle`, { mode: "saved_payment_method" }, { "idempotency-key": `settle-${randomUUID()}` }),
      call("POST", `/returns/${ret.id}/settle`, { mode: "saved_payment_method" }, { "idempotency-key": `settle-${randomUUID()}` }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [201, 409], JSON.stringify([a.json, b.json]));
    assert.equal(stripe.exchangePaymentIntentCalls.length - before, 1, "Stripe was asked to charge once");
    const rows = await chargesOn(ret.id);
    assert.deepEqual(rows.map((r) => [r.status, String(r.amountMinor)]), [["succeeded", "1000"]]);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test.skip("VRET HIGH 3: a second settle while the first is open or waiting for approval is refused, not charged", async () => {
    const { ret } = await openUpgrade();
    const before = stripe.exchangePaymentIntentCalls.length;
    // A card that is slow to answer: the first request holds its row while a second admin asks.
    let second: { status: number; json: Json } | undefined;
    stripe.duringPaymentIntent = async () => {
      stripe.duringPaymentIntent = null;
      second = await call("POST", `/returns/${ret.id}/settle`, { mode: "saved_payment_method" }, { "idempotency-key": `settle-${randomUUID()}` });
    };
    const first = await call("POST", `/returns/${ret.id}/settle`, { mode: "saved_payment_method" }, { "idempotency-key": `settle-${randomUUID()}` });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(second?.status, 409, JSON.stringify(second?.json));
    assert.equal(stripe.exchangePaymentIntentCalls.length - before, 1);

    // A request an agent made that still waits for a person counts against the balance too ($50 and over needs a person).
    const open = await openUpgrade(true, 3);
    const waiting = await call("POST", `/returns/${open.ret.id}/settle`, { mode: "payment_link" }, {}, agent);
    assert.equal(waiting.status, 202, JSON.stringify(waiting.json));
    const sessionsBefore = stripe.sessions.size;
    const blocked = await call("POST", `/returns/${open.ret.id}/settle`, { mode: "payment_link" });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.equal(stripe.sessions.size, sessionsBefore, "no payment link was made");
  });

  test.skip("VRET HIGH 3: a card call that times out is retried with the same key and never falls through to a payment link", async () => {
    const { ret } = await openUpgrade();
    const piBefore = stripe.exchangePaymentIntentCalls.length;
    const sessionsBefore = stripe.sessions.size;
    const key = { "idempotency-key": `settle-${randomUUID()}` };
    stripe.paymentIntentFault = "timeout_after";
    const first = await call("POST", `/returns/${ret.id}/settle`, { mode: "auto" }, key);
    assert.equal(first.status, 502, JSON.stringify(first.json));
    assert.equal(stripe.sessions.size, sessionsBefore, "a timeout is not a declined card: no payment link");
    const [pending] = await chargesOn(ret.id);
    assert.deepEqual([pending.status, pending.method], ["pending", "saved_payment_method"], "the row was written before Stripe was asked");
    // The balance is spoken for while the outcome is unknown.
    const other = await call("POST", `/returns/${ret.id}/settle`, { mode: "auto" }, { "idempotency-key": `settle-${randomUUID()}` });
    assert.equal(other.status, 409, JSON.stringify(other.json));

    const again = await call("POST", `/returns/${ret.id}/settle`, { mode: "auto" }, key);
    assert.equal(again.status, 201, JSON.stringify(again.json));
    assert.equal(again.json.settlement.id, pending.id, "the same row finished");
    assert.equal(again.json.settlement.status, "succeeded");
    assert.equal(stripe.exchangePaymentIntentCalls.length - piBefore, 1, "one payment intent for the whole story");
    assert.equal((await chargesOn(ret.id)).length, 1);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test.skip("VRET HIGH 3: a declined card falls back to a payment link on the same row, and a refused call frees the balance", async () => {
    const { ret } = await openUpgrade();
    stripe.failPaymentIntent = true;
    const link = await call("POST", `/returns/${ret.id}/settle`, { mode: "auto" }, { "idempotency-key": `settle-${randomUUID()}` });
    stripe.failPaymentIntent = false;
    assert.equal(link.status, 201, JSON.stringify(link.json));
    assert.deepEqual([link.json.settlement.method, link.json.settlement.status], ["payment_link", "pending"]);
    assert.equal((await chargesOn(ret.id)).length, 1, "one row, changed from the card attempt to the link");

    const other = await openUpgrade();
    stripe.failPaymentIntent = true;
    const declined = await call("POST", `/returns/${other.ret.id}/settle`, { mode: "saved_payment_method" });
    stripe.failPaymentIntent = false;
    assert.equal(declined.status, 409, JSON.stringify(declined.json));
    assert.deepEqual((await chargesOn(other.ret.id)).map((r) => r.status), ["failed"]);
    const retry = await call("POST", `/returns/${other.ret.id}/settle`, { mode: "saved_payment_method" });
    assert.equal(retry.status, 201, "a failed charge no longer holds the balance");
  });

  test.skip("VRET MED 4: an exchange on an order that was charged tax is refused, because the tax would be refunded and not charged again; a plain return is still allowed", async () => {
    const { order, lineB } = await placePaidOrder({ b: 1 });
    await t.pool.query("update base.cm__orders set tax_minor = 130, total_minor = total_minor + 130, stripe_amount_total_minor = stripe_amount_total_minor + 130, captured_minor = captured_minor + 130 where id = $1", [order.id]);
    try {
    const before = (await t.pool.query("select count(*)::int as n from base.cm__returns where order_id = $1", [order.id])).rows[0].n;
    const refused = await call("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: lineB!, quantity: 1, returnReason: "COLOR" }],
      exchangeLineItems: [{ variantId: shop.A.id, quantity: 1 }],
    });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.userErrors?.[0].code, "TAX_RECALCULATION_REQUIRED");
    assert.deepEqual(refused.json.userErrors?.[0].field, ["exchangeLineItems"]);
    assert.equal((await t.pool.query("select count(*)::int as n from base.cm__returns where order_id = $1", [order.id])).rows[0].n, before, "nothing was made");
    const plain = await call("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB!, quantity: 1, returnReason: "COLOR" }] });
    assert.equal(plain.status, 201, JSON.stringify(plain.json));
    } finally {
      // Put the order back as it was, so the invariants of the tests after this one hold.
      await t.pool.query("update base.cm__orders set tax_minor = 0, total_minor = total_minor - 130, stripe_amount_total_minor = stripe_amount_total_minor - 130, captured_minor = captured_minor - 130 where id = $1", [order.id]);
    }
  });

  /** What Stripe puts on a payment intent and a session for an exchange charge: the metadata the engine made. */
  const settlementTags = (orderId: string, returnId: string, settlementId: string) => ({ org_id: shop.orgId, order_id: orderId, return_id: returnId, return_settlement_id: settlementId, env: "test", host: "archway.test" });
  const statusOf = async (returnId: string) => (await chargesOn(returnId)).map((r) => r.status);

  test.skip("VRET MED 5: an exchange payment link that expires frees the balance", async () => {
    const { ret } = await openUpgrade(false);
    const link = await ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201);
    assert.equal(link.settlement.status, "pending");
    assert.equal((await call("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" })).status, 409, "the open link holds the balance");
    const ev = stripeEvent("checkout.session.expired", { id: link.settlement.stripeCheckoutSessionId, object: "checkout.session", status: "expired", payment_status: "unpaid", metadata: settlementTags(link.return.order.id, ret.id, link.settlement.id) });
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, ev)).status, 200);
    assert.deepEqual(await statusOf(ret.id), ["failed"]);
    const detail = await ok("GET", `/returns/${ret.id}`);
    assert.equal(detail.financialSummary.balanceDueMinor, "1000");
    assert.equal(detail.financialSummary.pendingChargeMinor, "0");
    assert.equal((await call("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" })).status, 201, "a new link can be made");
  });

  test.skip("VRET MED 5: a card charge that Stripe settles later is finished by payment_intent.succeeded, or failed by payment_failed", async () => {
    stripe.paymentIntentStatus = "processing";
    try {
      const a = await openUpgrade();
      const slow = await ok("POST", `/returns/${a.ret.id}/settle`, { mode: "saved_payment_method" }, 201);
      assert.equal(slow.settlement.status, "pending");
      const topicsBefore = (await t.pool.query("select count(*)::int as n from base.cm__outbox where org_id = $1 and topic like 'returns/%'", [shop.orgId])).rows[0].n;
      const paid = stripeEvent("payment_intent.succeeded", { id: slow.settlement.stripePaymentIntentId, object: "payment_intent", status: "succeeded", amount: 1000, metadata: settlementTags(a.order.id, a.ret.id, slow.settlement.id) });
      assert.equal((await deliver(app as unknown as Hono, shop.orgId, paid)).status, 200);
      assert.equal((await deliver(app as unknown as Hono, shop.orgId, paid)).status, 200, "a replay changes nothing");
      assert.deepEqual(await statusOf(a.ret.id), ["succeeded"]);
      const events = (await t.pool.query("select count(*)::int as n from base.cm__outbox where org_id = $1 and topic like 'returns/%'", [shop.orgId])).rows[0].n;
      assert.equal(events - topicsBefore, 1, "one event for the payment");
      assert.equal((await ok("GET", `/returns/${a.ret.id}`)).financialSummary.balanceDueMinor, "0");

      const b = await openUpgrade();
      const declined = await ok("POST", `/returns/${b.ret.id}/settle`, { mode: "saved_payment_method" }, 201);
      const failed = stripeEvent("payment_intent.payment_failed", { id: declined.settlement.stripePaymentIntentId, object: "payment_intent", status: "requires_payment_method", last_payment_error: { message: "Your card was declined." }, metadata: settlementTags(b.order.id, b.ret.id, declined.settlement.id) });
      assert.equal((await deliver(app as unknown as Hono, shop.orgId, failed)).status, 200);
      assert.deepEqual(await statusOf(b.ret.id), ["failed"]);
      assert.equal((await t.pool.query("select error_message from base.cm__return_settlements where id = $1", [declined.settlement.id])).rows[0].error_message, "Your card was declined.");
      assert.equal((await ok("GET", `/returns/${b.ret.id}`)).financialSummary.balanceDueMinor, "1000");
    } finally { stripe.paymentIntentStatus = "succeeded"; }
  });

  test.skip("VRET MED 5: a failed attempt on a payment link leaves the link open, and a payment_intent.succeeded of a link pays it once", async () => {
    const { order, ret } = await openUpgrade(false);
    const link = await ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201);
    const tags = settlementTags(order.id, ret.id, link.settlement.id);
    // The shopper's card was declined on Stripe's page: the page lets them try again, so the charge stays open.
    const failed = stripeEvent("payment_intent.payment_failed", { id: "pi_test_link_attempt", object: "payment_intent", status: "requires_payment_method", metadata: tags });
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, failed)).status, 200);
    assert.deepEqual(await statusOf(ret.id), ["pending"]);
    // Payment intent events can arrive before the session's own: either settles the row, once.
    const paid = stripeEvent("payment_intent.succeeded", { id: "pi_test_link_attempt", object: "payment_intent", status: "succeeded", amount: 1000, metadata: tags });
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, paid)).status, 200);
    assert.deepEqual(await statusOf(ret.id), ["succeeded"], "the payment intent alone pays the row");
    const done = stripeEvent("checkout.session.completed", { id: link.settlement.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: "pi_test_link_attempt", metadata: tags });
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, done)).status, 200);
    assert.deepEqual(await statusOf(ret.id), ["succeeded"]);
    assert.equal((await chargesOn(ret.id))[0].stripePaymentIntentId, "pi_test_link_attempt");
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test.skip("VRET LOW 8: a paid exchange queues Shopify's returns/process, and a policy change queues no invented topic", async () => {
    const topicsSince = async (since: Date) => (await t.pool.query<{ topic: string }>("select topic from base.cm__outbox where org_id = $1 and created_at >= $2 and (topic like 'return%') order by created_at, id", [shop.orgId, since])).rows.map((r) => r.topic);
    const mark = new Date();
    const { ret } = await openUpgrade();
    const settled = await ok("POST", `/returns/${ret.id}/settle`, { mode: "saved_payment_method" }, 201);
    assert.equal(settled.settlement.status, "succeeded");
    await ok("PUT", "/return-policy", { returnWindowDays: 31 });
    const topics = await topicsSince(mark);
    assert.ok(topics.includes("returns/process"), topics.join());
    assert.deepEqual(topics.filter((x) => x === "returns/exchange_paid" || x.startsWith("return_policy/")), [], "no topic Shopify does not have");
  });

  test.skip("paid-order -> return -> exchange (downgrade): refunds net difference through cm.payment.refund", async () => {
    const { order, pi, lineA } = await placePaidOrder({ a: 1 });
    await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);

    // Swap A ($20) for B ($10) -> net difference = -1000 ($10 refund to shopper).
    const created = await ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: lineA!, quantity: 1, returnReason: "SIZE_TOO_LARGE" }],
      exchangeLineItems: [{ variantId: shop.B.id, quantity: 1 }],
    }, 201);
    const ret = created.return;
    assert.equal(ret.financialSummary.netDifferenceMinor, "-1000");

    // Receive A before refunding.
    const rliId = ret.returnLineItems[0].id;
    await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: rliId, quantity: 1 }] });

    const detail = await ok("GET", `/returns/${ret.id}`);
    assert.equal(detail.refund.receivedValueMinor, "2000");
    assert.equal(detail.refund.exchangeTotalMinor, "1000");
    assert.equal(detail.refund.refundableMinor, "1000");

    const settled = await ok("POST", `/returns/${ret.id}/settle`, {}, 201);
    assert.equal(settled.refund.amountMinor, 1000);
    assert.equal(stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 1);

    const ev = stripeEvent("charge.refunded", chargeObject({
      paymentIntent: pi, amountRefunded: 1000, orgId: shop.orgId,
      refunds: [{ id: settled.refund.id, amount: 1000, reason: "requested_by_customer", created: 1_800_000_900 }],
    }));
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, ev)).status, 200);

    const [settlementRow] = await t.db.select().from(returnSettlements).where(and(eq(returnSettlements.orgId, shop.orgId), eq(returnSettlements.returnId, ret.id)));
    assert.equal(settlementRow.direction, "refund");
    assert.equal(settlementRow.amountMinor, 1000n);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test("return policy: window days, final-sale product field and tags, restocking fee and return shipping fee", async () => {
    // Update shop return policy via governed action cm.return_policy.set.
    const agentAttempt = await call("PUT", "/return-policy", { returnWindowDays: 14 }, {}, agent);
    assert.deepEqual([agentAttempt.status, agentAttempt.json.level], [202, 1], "policy change requires approval for agent");

    const updated = await ok("PUT", "/return-policy", {
      returnWindowDays: 14,
      finalSaleTags: ["final-sale", "clearance"],
      restockingFeePercent: 10,
      freeReturnShipping: false,
      returnShippingFeeMinor: 500,
      allowExchanges: true,
    });
    assert.equal(updated.returnPolicy.returnWindowDays, 14);
    assert.equal(updated.returnPolicy.restockingFeePercent, 10);
    assert.equal(updated.returnPolicy.effectiveReturnShippingFeeMinor, "500");

    // Order with A ($20): restocking fee 10% ($2) + return shipping ($5) -> net credit = $13 (1300).
    const { order, lineA } = await placePaidOrder({ a: 1 });
    const req = await ok("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: lineA!, quantity: 1, returnReason: "UNWANTED" }],
    }, 201);
    assert.equal(req.return.fees.restockingFeeMinor, "200");
    assert.equal(req.return.fees.returnShippingFeeMinor, "500");
    assert.equal(req.return.financialSummary.netDifferenceMinor, "-1300");

    // Approve & receive -> refundableMinor reflects fees (2000 - 200 - 500 = 1300).
    const appRes = await ok("POST", `/returns/${req.return.id}/approve`, {});
    await ok("POST", `/returns/${req.return.id}/receive`, {
      expectedVersion: appRes.return.version,
      returnLineItems: [{ returnLineItemId: req.return.returnLineItems[0].id, quantity: 1 }],
    });
    const det = await ok("GET", `/returns/${req.return.id}`);
    assert.equal(det.refund.refundableMinor, "1300");

    // Return window expired -> refused with 409 RETURN_WINDOW_EXPIRED.
    const oldOrder = await placePaidOrder({ b: 1 });
    await t.pool.query("update base.cm__orders set placed_at = now() - interval '30 days' where id = $1", [oldOrder.order.id]);
    const expired = await call("POST", `/orders/${oldOrder.order.number}/returns`, {
      returnLineItems: [{ lineItemId: oldOrder.lineB!, quantity: 1, returnReason: "UNWANTED" }],
    });
    assert.equal(expired.status, 409);
    assert.equal(expired.json.userErrors?.[0].code, "RETURN_WINDOW_EXPIRED");

    // Final-sale via tag -> refused with 409 FINAL_SALE.
    const freshOrder = await placePaidOrder({ b: 1 });
    await t.db.update(products).set({ tags: ["clearance"] }).where(eq(products.orgId, shop.orgId));
    const tagged = await call("POST", `/orders/${freshOrder.order.number}/returns`, {
      returnLineItems: [{ lineItemId: freshOrder.lineB!, quantity: 1, returnReason: "UNWANTED" }],
    });
    assert.equal(tagged.status, 409);
    assert.equal(tagged.json.userErrors?.[0].code, "FINAL_SALE");

    // Final-sale via product is_final_sale field -> refused with 409 FINAL_SALE.
    await t.db.update(products).set({ tags: [], isFinalSale: true }).where(eq(products.orgId, shop.orgId));
    const flagged = await call("POST", `/orders/${freshOrder.order.number}/returns`, {
      returnLineItems: [{ lineItemId: freshOrder.lineB!, quantity: 1, returnReason: "UNWANTED" }],
    });
    assert.equal(flagged.status, 409);
    assert.equal(flagged.json.userErrors?.[0].code, "FINAL_SALE");

    // Restore product & policy defaults cleanly.
    await t.db.update(products).set({ isFinalSale: false }).where(eq(products.orgId, shop.orgId));
    await ok("PUT", "/return-policy", { returnWindowDays: 30, restockingFeePercent: 0, freeReturnShipping: true, returnShippingFeeMinor: 0 });
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test.skip("exchange appliedDiscount, settle refund validation/idempotency, product isFinalSale via admin API, and cancel releases exchange stock", async () => {
    // 1. Exchange with Shopify appliedDiscount (50% off $20 A = $10 -> even swap with $10 B).
    const { order: o1, lineB: lb1 } = await placePaidOrder({ b: 1 });
    await ok("POST", `/orders/${o1.number}/fulfillments`, {}, 201);
    const evenEx = await ok("POST", `/orders/${o1.number}/returns/create`, {
      returnLineItems: [{ lineItemId: lb1!, quantity: 1, returnReason: "COLOR" }],
      exchangeLineItems: [{ variantId: shop.A.id, quantity: 1, appliedDiscount: { description: "Courtesy 50%", value: { percentage: 50 } } }],
    }, 201);
    assert.equal(evenEx.return.exchangeLineItems[0].discountMinor, "1000");
    assert.equal(evenEx.return.financialSummary.exchangeTotalMinor, "1000");
    assert.equal(evenEx.return.financialSummary.netDifferenceMinor, "0");

    // 2. Downgrade settle rejects invalid amountMinor with 400 and replays idempotently.
    const { order: o2, lineA: la2 } = await placePaidOrder({ a: 1 });
    await ok("POST", `/orders/${o2.number}/fulfillments`, {}, 201);
    const downEx = await ok("POST", `/orders/${o2.number}/returns/create`, {
      returnLineItems: [{ lineItemId: la2!, quantity: 1, returnReason: "SIZE_TOO_LARGE" }],
      exchangeLineItems: [{ variantId: shop.B.id, quantity: 1 }],
    }, 201);
    await ok("POST", `/returns/${downEx.return.id}/receive`, {
      expectedVersion: downEx.return.version,
      returnLineItems: [{ returnLineItemId: downEx.return.returnLineItems[0].id, quantity: 1 }],
    });
    const badAmt = await call("POST", `/returns/${downEx.return.id}/settle`, { amountMinor: "not-a-number" });
    assert.equal(badAmt.status, 400);
    const refundKey = { "idempotency-key": `settle-refund-${randomUUID()}` };
    const r1 = await ok("POST", `/returns/${downEx.return.id}/settle`, {}, 201, refundKey);
    const r2 = await ok("POST", `/returns/${downEx.return.id}/settle`, {}, 201, refundKey);
    assert.equal(r1.refund.id, r2.refund.id, "downgrade refund settle replays idempotently");

    // 3. Product isFinalSale updated via admin PATCH /products/:id is persisted and enforced.
    const { products: prodList } = await ok("GET", "/products");
    const productId = prodList[0].id as string;
    const prodBefore = await ok("GET", `/products/${productId}`);
    assert.equal(prodBefore.isFinalSale, false);
    await ok("PATCH", `/products/${productId}`, { expectedVersion: prodBefore.version, isFinalSale: true });
    const prodAfter = await ok("GET", `/products/${productId}`);
    assert.equal(prodAfter.isFinalSale, true);
    const { order: o3, lineB: lb3 } = await placePaidOrder({ b: 1 });
    const blocked = await call("POST", `/orders/${o3.number}/returns`, {
      returnLineItems: [{ lineItemId: lb3!, quantity: 1, returnReason: "UNWANTED" }],
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.userErrors?.[0].code, "FINAL_SALE");
    await ok("PATCH", `/products/${productId}`, { expectedVersion: prodAfter.version, isFinalSale: false });

    // 4. Cancelling an unshipped order with an approved exchange releases the exchange variant's committed stock.
    const { order: o4, lineB: lb4 } = await placePaidOrder({ b: 1 });
    const beforeCancelA = await levelOf(t.db, shop.orgId, shop.A.id);
    await ok("POST", `/orders/${o4.number}/returns/create`, {
      returnLineItems: [{ lineItemId: lb4!, quantity: 1, returnReason: "STYLE" }],
      exchangeLineItems: [{ variantId: shop.A.id, quantity: 1 }],
    }, 201);
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).committed, beforeCancelA.committed + 1);
    await ok("POST", `/orders/${o4.number}/cancel`, { reason: "customer", restock: true, by: "owner" });
    assert.equal((await levelOf(t.db, shop.orgId, shop.A.id)).committed, beforeCancelA.committed, "exchange stock released on order cancel");
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });
});
