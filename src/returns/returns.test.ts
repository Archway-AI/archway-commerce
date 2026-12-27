// Returns, through the real app on a real Postgres: the governed actions (registered, their levels, none moves money), the whole path (request,
// approve, receive, restock, refund through cm.payment.refund, close) with the outbox events and the stock ledger, the quantity cap under
// concurrency, every refused move, and the refund asking only the existing governed action.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { Hono } from "hono";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, levelOf, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { fulfillments, inventoryAdjustments, orders, returnExchangeLines, variants } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { insertRequest } from "../governance/ledger.ts";
import { checkRefund } from "../orders/refund.ts";
import { refundableOrderBalance } from "../orders/base-refund-reservation.ts";
import { lineValue, transitionReturn } from "./store.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

const TOKEN = testKey("returns-admin-token-for-tests");
type Json = Record<string, any>;

describe("return actions are governed", () => {
  test("registered, none moves money, the decisions need a person, an executor each", () => {
    const executors = buildExecutors({});
    const expected = { "cm.return.request": 2, "cm.return.approve": 1, "cm.return.decline": 1, "cm.return.receive": 2, "cm.return.restock": 2, "cm.return.close": 2, "cm.return.reopen": 2, "cm.return.cancel": 2 } as const;
    for (const [name, level] of Object.entries(expected) as [ActionName, number][]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(DEFAULT_RULES[name].level, level, name);
      assert.equal(typeof executors[name], "function", name);
    }
    assert.equal(ACTIONS["cm.payment.refund"].movesMoney, true, "the refund stays the one action that moves money");
  });
});

describe("lineValue shares a line's net total and rounds half up", () => {
  const line = (quantity: number, unit: bigint, discount = 0n, tax = 0n, edited: number | null = null, editDiscount = 0n) =>
    ({ quantity, unitPriceMinor: unit, discountMinor: discount, taxMinor: tax, editedQuantity: edited, editDiscountMinor: editDiscount });
  test("whole units, a discount, tax and cumulative rounding that never loses a cent", () => {
    assert.equal(lineValue(line(3, 1000n), 2), 2000n);
    assert.equal(lineValue(line(3, 1000n, 300n), 1), 900n, "(3000 - 300) / 3");
    assert.equal(lineValue(line(3, 1000n, 100n, 50n), 3), 2950n, "all units: the whole net total");
    const parts = [1, 2, 3].map((k) => lineValue(line(3, 1000n, 100n), k));
    assert.deepEqual(parts, [967n, 1933n, 2900n]);
    assert.equal(lineValue(line(3, 1n), 3), 3n);
    assert.equal(lineValue(line(2, 0n), 1), 0n);
    assert.equal(lineValue({ ...line(2, 1000n, 0n, 200n), editedQuantity: 1, editedTaxMinor: 90n, editDiscountMinor: 100n }, 1), 990n);
  });
  test("at the quantity an order edit left: the placed discount's share of those units, the edit's discount, and all of the tax", () => {
    assert.equal(lineValue(line(3, 1000n, 300n, 0n, 1), 1), 900n, "cut 3 -> 1: one unit with its 100 of the discount");
    assert.equal(lineValue(line(1, 1000n, 0n, 130n, 3), 3), 3130n, "raised 1 -> 3: three units, the tax as placed");
    assert.equal(lineValue(line(1, 1000n, 0n, 0n, 3), 1), 1000n);
    assert.equal(lineValue(line(3, 1000n, 0n, 0n, 2, 200n), 2), 1800n, "an edit's discount comes off");
    assert.equal(lineValue(line(3, 1000n, 0n, 0n, 0), 0), 0n, "taken to 0: worth nothing");
  });
});

describe("returns through the real app", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: Awaited<ReturnType<typeof createApp>>;
  let restoreLog: () => void;
  let agent: string;
  let staffToken: string;
  let seq = 0;

  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, who: string = TOKEN) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${who}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const ok = async (method: string, path: string, body?: unknown, status = 200) => {
    const res = await call(method, path, body);
    assert.equal(res.status, status, `${method} ${path}: ${JSON.stringify(res.json)}`);
    return res.json;
  };
  const topics = async () => (await t.pool.query<{ topic: string }>("select topic from base.cm__outbox where org_id = $1 and topic like 'returns/%' order by created_at, id", [shop.orgId])).rows.map((r) => r.topic);

  /** A paid order made the way production makes it: B (10.00) twice and A (20.00) once. */
  async function place(o: { b?: number; a?: number } = {}) {
    const i = ++seq;
    const lines = [{ variant: shop.B, quantity: o.b ?? 2 }, ...(o.a === 0 ? [] : [{ variant: shop.A, quantity: o.a ?? 1 }])];
    const c = await beginCheckout(app as unknown as Hono, shop, stripe, lines, [], `buyer${i}@example.com`);
    const pi = `pi_test_ret_${i}`;
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: pi }));
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, event)).status, 200);
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripePaymentIntentId, pi)));
    const { rows: items } = await t.pool.query<{ id: string; variant_id: string; quantity: number }>("select id, variant_id, quantity from base.cm__order_lines where order_id = $1 order by quantity desc, id", [order.id]);
    const byVariant = new Map(items.map((l) => [l.variant_id, l.id]));
    return { order, pi, lineB: byVariant.get(shop.B.id)!, lineA: byVariant.get(shop.A.id)! };
  }
  const request = (order: { number: number }, items: Json[], extra: Json = {}) => call("POST", `/orders/${order.number}/returns`, { returnLineItems: items, ...extra });

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("r_ret");
    shop = await seedShop(t.db, { stockA: 1000, stockB: 1000 });
    await seedKey(t.db, shop.orgId, TOKEN);
    stripe = new FakeStripe();
    app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) });
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    staffToken = staff.key;
    agent = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Returns bot", onBehalfOf: staff.id })).key;
  });
  after(async () => { restoreLog(); await t.drop(); });

  test("the whole path: request, approve, receive, restock, refund through cm.payment.refund, close; each step an event, the stock back, the money asked for once", async () => {
    const { order, pi, lineB } = await place();
    await ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineB, quantity: 1 }] }, 201);
    const level = await levelOf(t.db, shop.orgId, shop.B.id);
    assert.equal(level.committed, 1);

    const asked = await request(order, [{ lineItemId: lineB, quantity: 2, returnReason: "SIZE_TOO_LARGE", customerNote: "Too big" }], { note: "Customer emailed" });
    assert.equal(asked.status, 201, JSON.stringify(asked.json));
    const ret = asked.json.return;
    assert.deepEqual([ret.status, ret.name, ret.totalQuantity, ret.requestedBy, ret.note], ["REQUESTED", `#${order.number}-R1`, 2, "test owner", "Customer emailed"]);
    assert.deepEqual([ret.returnLineItems[0].returnReason, ret.returnLineItems[0].customerNote, ret.returnLineItems[0].lineItem.title, ret.returnLineItems[0].unprocessedQuantity], ["SIZE_TOO_LARGE", "Too big", "Tee", 2]);
    assert.match(ret.admin_graphql_api_id, /^gid:\/\/shopify\/Return\/\d+$/);
    const lineItemId = ret.returnLineItems[0].id;

    // Nothing arrives before approval.
    assert.equal((await call("POST", `/returns/${ret.id}/receive`, { expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: lineItemId, quantity: 1 }] })).status, 409);
    const approved = await ok("POST", `/returns/${ret.id}/approve`, {});
    assert.deepEqual([approved.return.status, typeof approved.return.requestApprovedAt, approved.return.version], ["OPEN", "string", 2]);

    const received = await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: lineItemId, quantity: 1 }] });
    assert.deepEqual([received.return.returnLineItems[0].processedQuantity, received.return.returnLineItems[0].unprocessedQuantity], [1, 1]);

    const partial = await call("POST", `/returns/${ret.id}/cancel`, {});
    assert.equal(partial.status, 409);
    assert.match(partial.json.error, /unprocessed/);

    const restocked = await ok("POST", `/returns/${ret.id}/restock`, { expectedVersion: 3, returnLineItems: [{ returnLineItemId: lineItemId, quantity: 1 }] });
    assert.equal(restocked.return.returnLineItems[0].restockedQuantity, 1);
    // Only the shipped unit goes back on hand.
    const after = await levelOf(t.db, shop.orgId, shop.B.id);
    assert.deepEqual([after.committed, after.onHand], [1, level.onHand + 1]);
    const [entry] = await t.db.select().from(inventoryAdjustments).where(and(eq(inventoryAdjustments.orgId, shop.orgId), eq(inventoryAdjustments.reason, "restock"), eq(inventoryAdjustments.variantId, shop.B.id)));
    assert.deepEqual([entry.committedDelta, entry.onHandDelta, entry.refType], [0, 1, "return_line"]);

    // The refund: one received unit of B is 10.00. Asked as the existing governed action, naming the return; Stripe is asked once, by that action.
    const detail = await ok("GET", `/returns/${ret.id}`);
    assert.deepEqual([detail.refund.receivedValueMinor, detail.refund.refundableMinor, detail.refund.requests], ["1000", "1000", []]);
    const refunded = await ok("POST", `/returns/${ret.id}/refund`, {}, 201);
    assert.equal(refunded.refund.amountMinor, 1000);
    const calls = stripe.refundCalls.filter((c) => c.params.payment_intent === pi);
    assert.deepEqual([calls.length, calls[0].params.amount], [1, 1000]);
    const [govRequest] = (await t.pool.query("select action, moves_money, status, params from base.cm__gov_requests where org_id = $1 and action = 'cm.payment.refund' and params ->> 'returnId' = $2", [shop.orgId, ret.id])).rows;
    assert.deepEqual([govRequest.action, govRequest.moves_money, govRequest.status, govRequest.params.returnId, govRequest.params.reason], ["cm.payment.refund", true, "executed", ret.id, `Return #${order.number}-R1`]);
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: pi, amountRefunded: 1000, orgId: shop.orgId, refunds: [{ id: refunded.refund.id, amount: 1000, reason: "requested_by_customer", created: 1_800_000_500 }] }));
    assert.equal((await deliver(app as unknown as Hono, shop.orgId, event)).status, 200);
    assert.deepEqual([(await t.pool.query("select refunded_minor::text as r, financial_status from base.cm__orders where id = $1", [order.id])).rows[0].r], ["1000"]);

    // The unit that is back is refunded; the other has not arrived, so nothing more is refundable yet.
    const again = await call("POST", `/returns/${ret.id}/refund`, {});
    assert.deepEqual([again.status, again.json.error], [409, "everything received on this return has already been refunded or asked for"]);

    const closed = await ok("POST", `/returns/${ret.id}/close`, {});
    assert.deepEqual([closed.return.status, typeof closed.return.closedAt], ["CLOSED", "string"]);
    assert.equal((await call("POST", `/returns/${ret.id}/receive`, { expectedVersion: closed.return.version, returnLineItems: [{ returnLineItemId: lineItemId, quantity: 1 }] })).status, 409);
    assert.deepEqual((await topics()).slice(-5), ["returns/request", "returns/approve", "returns/receive", "returns/restock", "returns/close"]);
    const payload = (await t.pool.query("select payload from base.cm__outbox where topic = 'returns/restock' order by created_at desc limit 1")).rows[0].payload;
    assert.deepEqual([payload.status, payload.name, payload.return_line_items[0].restocked_quantity, payload.order_name], ["OPEN", `#${order.number}-R1`, 1, `#${order.number}`]);

    const reopened = await ok("POST", `/returns/${ret.id}/reopen`, {});
    assert.deepEqual([reopened.return.status, reopened.return.closedAt, reopened.return.requestApprovedAt], ["OPEN", null, approved.return.requestApprovedAt]);
    assert.deepEqual(reopened.return.returnLineItems, closed.return.returnLineItems);
    assert.equal((await call("POST", `/returns/${ret.id}/cancel`, {})).status, 409, "reopening does not undo receipt, restock or refund");
    assert.deepEqual(await levelOf(t.db, shop.orgId, shop.B.id), after);
    assert.equal((await call("POST", `/returns/${ret.id}/refund`, {})).status, 409);
    assert.equal(stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 1);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "", "the stock, money and return rules still hold");
  });

  test("cancel releases the return once without refunding, restocking or erasing its history", async () => {
    const { order, lineB, pi } = await place({ b: 1, a: 0 });
    await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const items = [{ lineItemId: lineB, quantity: 1 }];
    const { return: asked } = (await request(order, items)).json;
    const path = `/returns/${asked.id}`;
    assert.equal((await call("POST", `${path}/cancel`, {})).status, 409);
    const { return: approved } = await ok("POST", `${path}/approve`, {});
    assert.equal((await request(order, items)).status, 409);
    const stock = await levelOf(t.db, shop.orgId, shop.B.id);
    const before = (await topics()).length;
    const key = { "idempotency-key": randomUUID() };
    const result = await call("POST", `${path}/cancel`, {}, key);
    assert.equal(result.status, 200, JSON.stringify(result.json));
    const ret = result.json.return;
    assert.deepEqual([ret.id, ret.status, ret.version, ret.requestApprovedAt, ret.closedAt], [asked.id, "CANCELED", approved.version + 1, approved.requestApprovedAt, null]);
    assert.deepEqual(ret.returnLineItems, approved.returnLineItems);
    assert.deepEqual(await call("POST", `${path}/cancel`, {}, key), result);
    for (const action of ["cancel", "close", "reopen", "refund"]) assert.equal((await call("POST", `${path}/${action}`, {})).status, 409, action);
    assert.deepEqual((await topics()).slice(before), ["returns/cancel"]);
    assert.deepEqual(await levelOf(t.db, shop.orgId, shop.B.id), stock);
    assert.equal(stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 0);
    assert.deepEqual((await ok("GET", "/returns?status=CANCELED")).returns.map((r: Json) => r.id), [asked.id]);
    assert.equal((await request(order, items)).status, 201);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  async function shippedReturn() {
    const { order, lineB } = await place({ b: 1, a: 0 });
    const { fulfillment } = await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const { return: asked } = await ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 1 }] }, 201);
    const path = `/returns/${asked.id}`;
    const { return: approved } = await ok("POST", `${path}/approve`, {});
    return { path, fulfillment, approved, order };
  }

  test("a stale staff confirmation cannot cancel a return closed and reopened in another tab", async () => {
    const { path, approved } = await shippedReturn();
    const version = approved.version;
    const closed = await ok("POST", `${path}/close`, { expectedVersion: version });
    const reopened = await ok("POST", `${path}/reopen`, { expectedVersion: closed.return.version });
    assert.equal((await call("POST", `${path}/cancel`, { expectedVersion: version })).status, 409);
    assert.equal((await call("POST", `${path}/cancel?expectedVersion=${version}`, {})).status, 409);
    assert.equal((await call("POST", `${path}/cancel`, { expectedVersion: "invalid" })).status, 400);
    const key = { "idempotency-key": randomUUID() };
    const body = { expectedVersion: reopened.return.version };
    const result = await call("POST", `${path}/cancel`, body, key);
    assert.equal(result.status, 200);
    assert.deepEqual(await call("POST", `${path}/cancel`, body, key), result);
    assert.equal((await call("POST", `${path}/cancel`, { expectedVersion: version }, key)).status, 409);
  });

  test("cancel requires the fulfillment to remain active and then releases it", async () => {
    const { path, fulfillment, approved } = await shippedReturn();
    const cancelShipment = `/fulfillments/${fulfillment.id}/cancel`;
    assert.equal((await call("POST", cancelShipment, { expectedVersion: fulfillment.version })).status, 409);
    // Simulate a historical shipment canceled outside the guarded admin route.
    await assert.rejects(t.db.transaction(async (tx) => {
      await tx.update(fulfillments).set({ status: "cancelled" }).where(and(eq(fulfillments.orgId, shop.orgId), eq(fulfillments.id, fulfillment.id)));
      await transitionReturn(tx, shop.orgId, approved.id, "cm.return.cancel", approved.version);
    }), /active fulfillment/);
    await ok("POST", `${path}/cancel`, {});
    await ok("POST", cancelShipment, { expectedVersion: fulfillment.version });
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test("cancel refuses a historical exchange, including an even swap", async () => {
    const { approved, order } = await shippedReturn();
    // New exchanges are disabled. An existing row still owns its exchange stock.
    const [variant] = await t.db.select().from(variants).where(and(eq(variants.orgId, shop.orgId), eq(variants.id, shop.A.id)));
    await assert.rejects(t.db.transaction(async (tx) => {
      await tx.insert(returnExchangeLines).values({
        orgId: shop.orgId, id: randomUUID(), orderId: order.id, returnId: approved.id,
        variantId: variant.id, productId: variant.productId, productTitle: "Tee", variantTitle: variant.title,
        quantity: 1, currency: order.currency, unitPriceMinor: variant.priceMinor, discountMinor: variant.priceMinor,
      });
      await transitionReturn(tx, shop.orgId, approved.id, "cm.return.cancel", approved.version);
    }), /exchange items/);
  });

  test("cancel rejects a stale approval after close and reopen", async () => {
    const { path, approved } = await shippedReturn();
    await ok("POST", `${path}/close`, {});
    await ok("POST", `${path}/reopen`, {});
    await assert.rejects(t.db.transaction((tx) => transitionReturn(tx, shop.orgId, approved.id, "cm.return.cancel", approved.version)), /return changed/);
    await ok("POST", `${path}/cancel`, {});
  });

  test("an unallocated full refund also prevents cancellation", async () => {
    const { order, path } = await shippedReturn();
    await ok("POST", `/orders/${order.number}/refunds`, { amountMinor: Number(order.capturedMinor), reason: "Full refund" }, 201);
    assert.equal((await call("POST", `${path}/cancel`, {})).status, 409);
  });

  test("a direct refund prevents canceling the overlapping return only", async () => {
    const { order, lineB } = await place({ b: 3, a: 0 });
    await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const openReturn = async () => {
      const { return: asked } = (await request(order, [{ lineItemId: lineB, quantity: 1 }])).json;
      await ok("POST", `/returns/${asked.id}/approve`, {});
      return `/returns/${asked.id}/cancel`;
    };
    const first = await openReturn();
    const second = await openReturn();
    await ok("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }] }, 201);
    assert.equal((await call("POST", first, {})).status, 409);
    await ok("POST", second, {});
    assert.equal((await call("POST", first, {})).status, 409);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test("competing cancellations record one version change and one event", async () => {
    const { path, approved } = await shippedReturn();
    const before = (await topics()).length;
    const results = await Promise.all([1, 2].map(() => call("POST", `${path}/cancel`, {}, { "idempotency-key": randomUUID() })));
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const saved = results.find((r) => r.status === 200)!.json.return;
    assert.deepEqual([saved.status, saved.version], ["CANCELED", approved.version + 1]);
    assert.deepEqual((await topics()).slice(before), ["returns/cancel"]);
  });

  test("cancel and receipt serialize even when submitted together", async () => {
    const { path, approved } = await shippedReturn();
    const before = (await topics()).length;
    const [cancel, receive] = await Promise.all([
      call("POST", `${path}/cancel`, {}),
      call("POST", `${path}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: 1 }] }),
    ]);
    assert.deepEqual([cancel.status, receive.status].sort(), [200, 409]);
    assert.deepEqual((await topics()).slice(before), [cancel.status === 200 ? "returns/cancel" : "returns/receive"]);
    assert.equal((await call("POST", `${path}/cancel`, {})).status, 409);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  async function baseRefundFixture() {
    const { order, pi, lineB } = await place();
    const { return: ret } = (await request(order, [{ lineItemId: lineB, quantity: 1 }])).json;
    await ok("POST", `/returns/${ret.id}/approve`, {});
    await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    const orgId = shop.orgId;
    const baseRequestId = `breq_${randomUUID()}`;
    const close = async (params: { idOrNumber: string; amountMinor: number; returnId?: string } = { idOrNumber: String(order.number).padStart(9, "0"), amountMinor: 1000, returnId: ret.id }) => {
      const held = await insertRequest(t.db, "base", {
        orgId, action: "cm.payment.refund", params, paramsSha256: randomUUID(),
        level: 1, movesMoney: true, requester: { kind: "person", role: "owner", display: "Owner", orgId, id: randomUUID() },
        idempotencyKey: randomUUID(), status: "approved", executor: "base", approval: "policy", baseRequestId, reason: "Return", now: new Date(),
      });
      await ok("POST", `/approvals/${held.id}/close`, { reason: "Base is offline" });
      return held.id;
    };
    const refund = (status: string, currency = order.currency) => ({
      id: `re_${randomUUID()}`, object: "refund", status, payment_intent: pi, amount: 1000, currency: currency.toLowerCase(),
      metadata: { governance_request_id: baseRequestId },
    });
    const send = async (event: ReturnType<typeof stripeEvent>) => {
      assert.equal((await deliver(app as unknown as Hono, orgId, event)).status, 200);
    };
    const remaining = async () => (await ok("GET", `/returns/${ret.id}`)).refund.refundableMinor;
    const check = (amountMinor: number) => checkRefund(t.db, orgId, { idOrNumber: order.id, amountMinor, reason: "Return" });
    return { close, refund, send, remaining, check, order, pi, ret };
  }

  test("a failed Stripe attempt recorded before the Base request leaves its reservation intact", async () => {
    const f = await baseRefundFixture();
    await f.send(stripeEvent("refund.failed", f.refund("failed")));
    await f.close();
    assert.equal(await f.remaining(), "0");
    await assert.rejects(f.check(Number(f.order.capturedMinor)), /left to refund/);
  });

  test("a failed Stripe attempt holds the return until a Base retry pays it exactly once", async () => {
    const f = await baseRefundFixture();
    await f.close();
    const available = Number(f.order.capturedMinor) - 1000;
    assert.equal(await f.remaining(), "0");
    await f.check(available);
    await assert.rejects(f.check(available + 1), /left to refund/);
    await f.send(stripeEvent("refund.updated", f.refund("failed", "JPY")));
    assert.equal(await f.remaining(), "0", "a different currency cannot release the reservation");
    await f.send(stripeEvent("refund.updated", f.refund("failed")));
    assert.equal(await f.remaining(), "0");
    assert.equal((await call("POST", `/returns/${f.ret.id}/refund`, {})).status, 409);
    await assert.rejects(f.check(available + 1), /left to refund/);
    const paid = f.refund("succeeded");
    const event = stripeEvent("charge.refunded", chargeObject({
      orgId: shop.orgId, paymentIntent: f.pi, amountRefunded: 1000, currency: f.order.currency.toLowerCase(), refunds: [paid],
    }));
    await f.send(event);
    await f.send(event);
    assert.equal(await f.remaining(), "0", "a successful payment still consumes the return after a failed attempt");
    assert.equal((await f.check(available)).order.refundedMinor, 1000n);
    await assert.rejects(f.check(available + 1), /left to refund/);
  });

  test("split Stripe refunds cover one Base reservation", async () => {
    const f = await baseRefundFixture();
    await f.close();
    const available = Number(f.order.capturedMinor) - 1000;
    const a = { ...f.refund("succeeded"), amount: 600 };
    const b = { ...f.refund("succeeded"), amount: 400 };
    await f.send(stripeEvent("charge.refunded", chargeObject({
      orgId: shop.orgId, paymentIntent: f.pi, amountRefunded: 1000, currency: f.order.currency.toLowerCase(), refunds: [a, b],
    })));
    assert.equal((await f.check(available)).order.refundedMinor, 1000n);
    await assert.rejects(f.check(available + 1), /left to refund/);
    assert.equal(await f.remaining(), "0");
  });

  test("a partial Stripe refund counts once while the rest stays reserved", async () => {
    const f = await baseRefundFixture();
    await f.close();
    const available = Number(f.order.capturedMinor) - 1000;
    const leg = { ...f.refund("pending"), amount: 600 };
    await f.send(stripeEvent("refund.updated", leg));
    await f.send(stripeEvent("refund.updated", leg));
    await f.check(available);
    await assert.rejects(f.check(available + 1), /left to refund/);
    await f.send(stripeEvent("refund.failed", { ...leg, status: "failed" }));
    await f.check(available);
    await assert.rejects(f.check(available + 1), /left to refund/);
  });

  test("an owner can release a closed Base reservation against settled, untagged Stripe refunds", async () => {
    const f = await baseRefundFixture();
    const requestId = await f.close();
    const path = `/approvals/${requestId}/release-refund-reservation`;
    const available = Number(f.order.capturedMinor) - 1000;
    const a = { ...f.refund("succeeded"), metadata: {}, amount: 600 };
    const b = { ...f.refund("pending"), metadata: {}, amount: 400 };
    await f.send(stripeEvent("refund.updated", a));
    await f.send(stripeEvent("refund.updated", b));
    const body = { reason: "Matched in Stripe", stripeRefundIds: [a.id, b.id] };
    await assert.rejects(f.check(available), /left to refund/);
    for (const who of [agent, staffToken]) {
      assert.equal((await call("POST", path, body, {}, who)).status, 403);
    }
    assert.equal((await call("POST", path, { ...body, stripeRefundIds: ["total:ch_historical:1000"] })).status, 400);
    assert.equal((await call("POST", path, body)).status, 409, "a pending leg cannot be released manually");
    await f.send(stripeEvent("refund.updated", { ...b, status: "succeeded" }));

    const headers = { "Idempotency-Key": randomUUID() };
    const done = await call("POST", path, body, headers);
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.deepEqual(await call("POST", path, body, headers), done);
    assert.equal((await f.check(available)).order.refundedMinor, 1000n);
    assert.equal(await f.remaining(), "0", "the paid return cannot be refunded twice");
    const { rows: audit } = await t.pool.query(
      "select payload from base.cm__outbox where org_id = $1 and topic = 'approvals/refund_reservation_release' and payload ->> 'request_id' = $2", [shop.orgId, requestId]);
    assert.equal(audit.length, 1);
    assert.equal(audit[0].payload.reason, body.reason);
    const { rows: receipts } = await t.pool.query(
      "select event from base.cm__gov_receipts where org_id = $1 and action = 'cm.approval.release_refund_reservation' and request_id in (select id from base.cm__gov_requests where org_id = $1 and idempotency_key = $2) and event = 'executed'", [shop.orgId, headers["Idempotency-Key"]]);
    assert.equal(receipts.length, 1);
    await f.send(stripeEvent("refund.failed", { ...b, status: "failed" }));
    assert.equal((await f.check(available)).order.refundedMinor, 600n);
    await assert.rejects(f.check(available + 1), /left to refund/, "a later failure restores its share of the hold");

    const other = await f.close({ idOrNumber: f.order.id, amountMinor: 600 });
    assert.equal((await call("POST", `/approvals/${other}/release-refund-reservation`, { ...body, stripeRefundIds: [a.id] })).status, 409);
    const approved = await insertRequest(t.db, "standalone", {
      orgId: shop.orgId, action: "cm.approval.release_refund_reservation", params: { ...body, requestId: other }, paramsSha256: randomUUID(),
      level: 1, movesMoney: false, requester: { kind: "person", role: "owner", display: "Owner", orgId: shop.orgId, id: randomUUID() },
      idempotencyKey: randomUUID(), status: "approved", executor: "commerce", approval: "person", reason: "Approved", now: new Date(),
    });
    const execute = await call("POST", `/approvals/${approved.id}/execute`, {}, {}, staffToken);
    assert.equal(execute.status, 403);
    assert.equal(execute.json.code, "owner_only");
  });

  test("erasure removes the Stripe journal payload and keeps a tagged Base refund booked", async () => {
    const f = await baseRefundFixture();
    assert.ok(f.order.customerId);
    await f.close();
    const event = stripeEvent("refund.updated", f.refund("succeeded"));
    await f.send(event);
    const available = Number(f.order.capturedMinor) - 1000;
    await f.check(available);
    await ok("POST", `/customers/${f.order.customerId}/privacy/redact`, { by: "Owner", force: true });
    const { rows: journal } = await t.pool.query("select payload from base.cm__provider_events where org_id = $1 and event_id = $2", [shop.orgId, event.id]);
    assert.equal(journal[0].payload.redacted, true);
    assert.equal(journal[0].payload.data.object.metadata, undefined);
    assert.equal((await f.check(available)).order.refundedMinor, 1000n);
  });

  test("the refund balance uses an order index with a large Base request history", async () => {
    const f = await baseRefundFixture();
    await f.close();
    await t.pool.query(`insert into base.cm__gov_requests
      (org_id,id,action,params,params_sha256,moves_money,level,requester,requester_id,idempotency_key,status,executor,reason,expires_at)
      select $1,gen_random_uuid(),'cm.payment.refund',jsonb_build_object('idOrNumber', '1' || i::text || '0000000000', 'amountMinor', 1000),
        'digest',true,1,'{}','owner',gen_random_uuid(),'closed','base','Refund',now()
      from generate_series(1, 70000) as i`, [shop.orgId]);
    await t.pool.query("analyze base.cm__gov_requests");
    let query = "";
    let values: unknown[] = [];
    const db = drizzle(t.pool, { logger: { logQuery(sql, params) { query = sql; values = params; } } });
    assert.equal(await refundableOrderBalance(db, f.order), f.order.capturedMinor - 1000n);
    const { rows } = await t.pool.query(`explain (analyze, format json) ${query}`, values);
    assert.ok(JSON.stringify(rows).includes("cm__gov_requests_base_refund_order_ix"), "the order-scoped index appears in the executed plan");
    await t.pool.query("delete from base.cm__gov_requests where org_id = $1 and params_sha256 = 'digest'", [shop.orgId]);
  });

  test("a line cannot be returned more than it was bought, across returns, even when two requests race; a declined return gives its units back", async () => {
    const { order, lineB } = await place({ a: 0 });
    const item = (quantity: number) => [{ lineItemId: lineB, quantity, returnReason: "UNWANTED" }];
    assert.equal((await request(order, item(3))).status, 409);
    const race = await Promise.all([request(order, item(1)), request(order, item(2)), request(order, item(2))]);
    const done = race.filter((r) => r.status === 201);
    assert.deepEqual(race.filter((r) => r.status !== 201).every((r) => r.status === 409), true);
    assert.equal(done.reduce((sum, r) => sum + r.json.return.totalQuantity, 0) <= 2, true, "at most the 2 bought");
    assert.deepEqual(done.map((r) => r.json.return.name).sort(), done.map((_, i) => `#${order.number}-R${i + 1}`), "the returns of an order are numbered without a gap");

    const first = done[0].json.return;
    const declined = await ok("POST", `/returns/${first.id}/decline`, { declineReason: "RETURN_PERIOD_ENDED", declineNote: "Past 30 days" });
    assert.deepEqual([declined.return.status, declined.return.decline], ["DECLINED", { reason: "RETURN_PERIOD_ENDED", note: "Past 30 days" }]);
    const taken = done.slice(1).reduce((sum, r) => sum + r.json.return.totalQuantity, 0);
    assert.equal((await request(order, item(2 - taken))).status, 201, "the declined return's units can be asked for again");
    assert.ok((await topics()).includes("returns/decline"));
  });

  test("refused moves: the wrong state, the wrong amount, a stale version, a line of another order, an order not paid", async () => {
    const { order, lineB, lineA } = await place();
    const other = await place();
    await ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineA, quantity: 1 }] }, 201);
    assert.equal((await request(order, [{ lineItemId: other.lineB, quantity: 1 }])).status, 404, "a line of another order");
    assert.equal((await request(order, [{ lineItemId: lineB, quantity: 0 }])).status, 400);
    assert.equal((await request(order, [{ lineItemId: lineB, quantity: 1, returnReason: "BORED" }])).status, 400);
    assert.equal((await request(order, [])).status, 400);
    assert.equal((await request(order, [{ lineItemId: lineB, quantity: 1 }, { lineItemId: lineB, quantity: 1 }])).status, 400, "one line once");
    assert.equal((await call("POST", `/orders/99999999/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 1 }] })).status, 404);

    const ret = (await ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineA, quantity: 1 }] }, 201)).return;
    const item = ret.returnLineItems[0].id;
    for (const verb of ["receive", "restock", "close"]) assert.equal((await call("POST", `/returns/${ret.id}/${verb}`, { expectedVersion: 1, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] })).status, 409, `${verb} before approval`);
    assert.equal((await call("POST", `/returns/${ret.id}/refund`, {})).status, 409, "no refund before approval");
    assert.equal((await call("POST", `/returns/${ret.id}/decline`, { declineReason: "BECAUSE" })).status, 400);
    await ok("POST", `/returns/${ret.id}/approve`, {});
    assert.equal((await call("POST", `/returns/${ret.id}/approve`, {})).status, 409, "approved twice");
    assert.equal((await call("POST", `/returns/${ret.id}/decline`, { declineReason: "OTHER" })).status, 409, "an open return cannot be declined");
    assert.equal((await call("POST", `/returns/${ret.id}/receive`, { expectedVersion: 1, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] })).status, 409, "stale version");
    assert.equal((await call("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: item, quantity: 2 }] })).status, 409, "more than asked");
    assert.equal((await call("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: randomUUID(), quantity: 1 }] })).status, 404);
    assert.equal((await call("POST", `/returns/${ret.id}/restock`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] })).status, 409, "restock what has not arrived");
    assert.equal((await call("POST", `/returns/${ret.id}/refund`, {})).json.error, "nothing has been received on this return yet: refund what arrived");

    await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] });
    assert.equal((await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 2001 })).status, 409, "more than the unit is worth (20.00)");
    assert.equal((await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 0 })).status, 400);
    assert.equal((await call("POST", `/returns/${ret.id}/restock`, { expectedVersion: 3, locationId: randomUUID(), returnLineItems: [{ returnLineItemId: item, quantity: 1 }] })).status, 404, "unknown location");
    assert.equal((await call("POST", `/returns/${randomUUID()}/approve`, {})).status, 404);
    assert.equal((await call("GET", `/returns?status=nope`)).status, 400);

    // An order that is not paid cannot have a return.
    await t.pool.query("update base.cm__orders set financial_status = 'refunded' where id = $1", [other.order.id]);
    const refusal = await request(other.order, [{ lineItemId: other.lineB, quantity: 1 }]);
    assert.deepEqual([refusal.status, /refunded: only a paid order/.test(refusal.json.error)], [409, true]);
    await t.pool.query("update base.cm__orders set financial_status = 'paid' where id = $1", [other.order.id]); // put the order back as it was
  });

  test("refunds on a return are capped by what arrived and by the requests already made, including one still waiting for a person", async () => {
    const { order, pi, lineB } = await place({ b: 6, a: 0 });
    const ret = (await ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 6, returnReason: "DEFECTIVE" }] }, 201)).return;
    const item = ret.returnLineItems[0].id;
    await ok("POST", `/returns/${ret.id}/approve`, {});
    await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: item, quantity: 6 }] });

    // 60.00 is level 1 for an agent: it waits, and what it asks for is spoken for.
    const concurrent = await Promise.all([1, 2].map(() => call("POST", `/returns/${ret.id}/refund`, { amountMinor: 5500, reason: "Defective batch" }, { "idempotency-key": randomUUID() }, agent)));
    assert.deepEqual(concurrent.map(r => r.status).sort(), [202, 409]);
    const asAgent = concurrent.find(r => r.status === 202)!;
    assert.deepEqual([asAgent.status, asAgent.json.level], [202, 1]);
    assert.equal(stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 0);
    const detail = await ok("GET", `/returns/${ret.id}`);
    assert.deepEqual([detail.refund.requestedMinor, detail.refund.refundableMinor, detail.refund.requests.map((r: Json) => [r.status, r.amountMinor])], ["5500", "500", [["pending", "5500"]]]);
    assert.equal((await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 501 })).status, 409);
    const reservedLine = await call("POST", `/orders/${order.number}/refunds/suggest`, {
      refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "NO_RESTOCK" }],
    });
    assert.equal(reservedLine.status, 409, "a pending return refund reserves the same merchandise on the order route");
    const rest = await ok("POST", `/returns/${ret.id}/refund`, {}, 201);
    assert.equal(rest.refund.amountMinor, 500, "the default is everything that is left");

    const approved = await call("POST", `/approvals/${asAgent.json.requestId}/approve`, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.deepEqual(stripe.refundCalls.filter((c) => c.params.payment_intent === pi).map((c) => c.params.amount).sort(), [500, 5500]);
  });

  test("VRET MED 7 and LOW 10: a refund whose ledger row cannot be written stays counted, and sending it again finishes it once", async () => {
    const { order, pi, lineB } = await place({ b: 2, a: 0 });
    const ret = (await ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 2, returnReason: "DEFECTIVE" }] }, 201)).return;
    await ok("POST", `/returns/${ret.id}/approve`, {});
    await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 2 }] });
    const block = async (on: boolean) => {
      if (!on) { await t.pool.query("drop trigger if exists ret_ledger_block on base.cm__return_settlements"); return; }
      await t.pool.query("create or replace function base.ret_ledger_block() returns trigger language plpgsql as $$ begin raise exception 'the ledger is down'; end $$");
      await t.pool.query("create trigger ret_ledger_block before insert on base.cm__return_settlements for each row when (new.direction = 'refund') execute function base.ret_ledger_block()");
    };
    const refundsOnPi = () => stripe.refundCalls.filter((c) => c.params.payment_intent === pi);
    const key = { "idempotency-key": `ledger-${randomUUID()}` };

    await block(true);
    try {
      const first = await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 1500, reason: "Defective" }, key);
      assert.equal(first.status, 502, JSON.stringify(first.json));
      assert.equal(refundsOnPi().length, 1, "Stripe made the refund");
      // The money left, so the request still counts against what the return can be refunded for: nothing more than the 5.00 left can be asked.
      const detail = await ok("GET", `/returns/${ret.id}`);
      assert.deepEqual([detail.refund.requestedMinor, detail.refund.refundableMinor], ["1500", "500"]);
      assert.equal((await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 2000 })).status, 409, "the whole value cannot be asked for again");
    } finally { await block(false); }

    const again = await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 1500, reason: "Defective" }, key);
    assert.equal(again.status, 201, JSON.stringify(again.json));
    assert.equal(refundsOnPi().length, 1, "Stripe was asked once for the whole story");
    const ledger = (await t.pool.query("select direction, status, amount_minor::text as amount from base.cm__return_settlements where return_id = $1", [ret.id])).rows;
    assert.deepEqual(ledger, [{ direction: "refund", status: "succeeded", amount: "1500" }]);
    const detail = await ok("GET", `/returns/${ret.id}`);
    assert.deepEqual([detail.refund.requestedMinor, detail.refund.refundableMinor], ["1500", "500"]);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test("restock for a fulfilled order adds to what is on hand; the same request replayed adds nothing; an agent's approval and request levels hold", async () => {
    const { order, lineA } = await place({ b: 1 });
    await ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const before = await levelOf(t.db, shop.orgId, shop.A.id);
    const asked = await call("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineA, quantity: 1 }] }, {}, agent);
    assert.equal(asked.status, 201, "level 2: an agent may log a request");
    // requestedBy is a name a caller typed (a staff member, or the customer), so an agent without customer_pii does not read it; a person does.
    assert.equal(asked.json.return.requestedBy, null);
    const ret = asked.json.return;
    assert.equal((await ok("GET", `/returns/${ret.id}`)).requestedBy, "Returns bot");
    const pending = await call("POST", `/returns/${ret.id}/approve`, {}, {}, agent);
    assert.deepEqual([pending.status, pending.json.level], [202, 1], "level 1: approving waits for a person");
    assert.equal((await ok("GET", `/returns/${ret.id}`)).status, "REQUESTED");
    assert.equal((await call("POST", `/approvals/${pending.json.requestId}/approve`, {})).status, 200);
    assert.equal((await ok("GET", `/returns/${ret.id}`)).status, "OPEN");

    const item = ret.returnLineItems[0].id;
    await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] });
    const key = { "idempotency-key": `restock-${randomUUID()}` };
    const body = { expectedVersion: 3, returnLineItems: [{ returnLineItemId: item, quantity: 1 }] };
    const first = await call("POST", `/returns/${ret.id}/restock`, body, key);
    const second = await call("POST", `/returns/${ret.id}/restock`, body, key);
    assert.deepEqual([first.status, second.status, second.json.return.returnLineItems[0].restockedQuantity], [200, 200, 1]);
    const after = await levelOf(t.db, shop.orgId, shop.A.id);
    assert.deepEqual([after.onHand - before.onHand, after.committed - before.committed], [1, 0]);
    assert.equal((await t.pool.query("select count(*)::int as n from base.cm__inventory_adjustments where reason = 'restock' and variant_id = $1", [shop.A.id])).rows[0].n, 1);
    assert.equal(formatViolations(await checkInvariants(t.pool)), "");
  });

  test("a refund retried with the same Idempotency-Key replays the first answer; the same key with another amount is refused", async () => {
    const { order, pi, lineB } = await place({ b: 3, a: 0 });
    const ret = (await ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 3 }] }, 201)).return;
    await ok("POST", `/returns/${ret.id}/approve`, {});
    await ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 3 }] });
    const key = { "idempotency-key": `ret-refund-${randomUUID()}` };
    const first = await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 1000 }, key);
    const again = await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 1000 }, key);
    assert.deepEqual([first.status, again.status, again.json.refund.id === first.json.refund.id], [201, 201, true]);
    assert.equal(stripe.refundCalls.filter((c) => c.params.payment_intent === pi).length, 1, "one Stripe refund");
    const other = await call("POST", `/returns/${ret.id}/refund`, { amountMinor: 1500 }, key);
    assert.deepEqual([other.status, other.json.userErrors?.[0].field], [409, ["amountMinor"]]);
    // A new key is a new request and sees the first one's amount as spoken for.
    const rest = await ok("POST", `/returns/${ret.id}/refund`, {}, 201);
    assert.equal(rest.refund.amountMinor, 2000);
  });

  test("refusals carry Shopify's userErrors beside error: field path, message and code", async () => {
    const { order, lineB } = await place({ a: 0 });
    const bad = await request(order, [{ lineItemId: lineB, quantity: 0, returnReason: "UNWANTED" }]);
    assert.deepEqual([bad.status, bad.json.userErrors], [400, [{ field: ["returnLineItems", "0", "quantity"], message: bad.json.error, code: "INVALID" }]]);
    const missing = await call("POST", `/returns/${randomUUID()}/approve`, {});
    assert.deepEqual([missing.status, missing.json.userErrors?.[0].code, missing.json.userErrors?.[0].field], [404, "NOT_FOUND", null]);
    const ret = (await ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 1 }] }, 201)).return;
    await ok("POST", `/returns/${ret.id}/approve`, {});
    const twice = await call("POST", `/returns/${ret.id}/approve`, {});
    assert.deepEqual([twice.status, twice.json.userErrors?.[0].code], [409, "INVALID"]);
  });

  test("lists: by order, by status", async () => {
    const { order, lineB } = await place({ a: 0 });
    await ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineB, quantity: 1 }] }, 201);
    const byOrder = await ok("GET", `/orders/${order.number}/returns`);
    assert.deepEqual(byOrder.returns.map((r: Json) => r.name), [`#${order.number}-R1`]);
    assert.ok((await ok("GET", "/returns?status=requested")).returns.some((r: Json) => r.name === `#${order.number}-R1`));
    assert.equal((await call("GET", "/returns/not-a-uuid")).status, 400);
  });
});
