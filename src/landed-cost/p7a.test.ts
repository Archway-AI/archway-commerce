import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { and, eq, isNull, sql } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { createKey } from "../governance/keys.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { cronRoutes, REPLAY_CRON_PATH } from "../ops/cron.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { checkoutSettings, fulfillmentHolds, fulfillments, inventoryLevels, landedCostOperations as ops,
  locations, orders, refunds, shops, fulfillmentOrderLines, landedCostQuotes } from "../db/schema.ts";
import { holdFulfillmentOrder, holdInput, releaseFulfillmentOrderHold } from "../fulfillment/holds.ts";
import { syncFulfillmentOrders } from "../fulfillment/orders.ts";
import { sumMinor } from "../money/money.ts";
import { lockOrder } from "../orders/common.ts";
import { processPaidOrder } from "../orders/processing.ts";
import { refundOrder } from "../orders/refund.ts";
import { move } from "../orders/stock.ts";
import { landedCostGate, requoteAndRecommitLandedCost, waiveLandedCostGate } from "./gate-actions.ts";
import { digest, identity } from "./operations.ts";
import { assertNoDoubleTaxation, computeLandedCostOrderTotal } from "./port.ts";
import { withLandedCostPort } from "./provider.ts";
import { landedMinor } from "./service.ts";
import { fraudAccounts, fulfillmentOrders } from "../db/schema.ts";
import { FakeSignifyd } from "../fraud/fake-signifyd.ts";
import { signifydFraudProvider } from "../fraud/signifyd-adapter.ts";
import { drainFraudWork } from "../ops/fraud-replay-worker.ts";
import { paidDdp, payDdpCart, zonosCart } from "./test-support.ts";
import { sweepLandedCost } from "./worker.ts";

test("Signifyd approval leaves the Zonos hold in place until the DDP commit allows shipping", async t => {
  const { db, pool, drop } = await testDatabase("ddpfraud");
  t.after(drop);
  const cart = await zonosCart(db);
  const { orgId } = cart.shop;
  const id = randomUUID();
  await db.insert(fraudAccounts).values({ orgId, id, fraudProvider: "signifyd", accountRef: "team-sandbox", live: false });
  await db.update(shops).set({ fraudProvider: "signifyd", fraudAccountId: id, holdHighRiskOrders: false }).where(eq(shops.orgId, orgId));
  await db.insert(checkoutSettings).values({ orgId, autoFulfill: "ALL" }).onConflictDoUpdate({
    target: checkoutSettings.orgId, set: { autoFulfill: "ALL" },
  });
  const { order, port } = await payDdpCart(db, cart);
  const check = async (handles: string[], shipped: number) => {
    const fos = await db.select().from(fulfillmentOrders).where(eq(fulfillmentOrders.orderId, order.id));
    assert.equal(fos.length, 1);
    if (handles.length) assert.equal(fos[0].status, "on_hold");
    const holds = await db.select().from(fulfillmentHolds).where(and(
      eq(fulfillmentHolds.fulfillmentOrderId, fos[0].id), isNull(fulfillmentHolds.releasedAt)));
    assert.deepEqual(holds.map(h => h.handle).sort(), handles);
    assert.equal((await db.select().from(fulfillments).where(eq(fulfillments.orderId, order.id))).length, shipped);
    assert.deepEqual(await checkInvariants(pool), []);
  };
  await check(["fraud:signifyd", "landed_cost:zonos"], 0);
  const sig = new FakeSignifyd();
  sig.script.set(order.checkoutId!, "ACCEPT");
  await drainFraudWork(db, orgId, {
    env: { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" },
    portFor: () => signifydFraudProvider({ apiKey: sig.apiKey, environment: "sandbox", transport: sig.transport }),
  });
  await check(["landed_cost:zonos"], 0);
  await withLandedCostPort(port, () => sweepLandedCost(db, orgId));
  await check([], 1);
});

async function world(t: TestContext, quantity = 1) {
  const { db, pool, drop } = await testDatabase("p7agate");
  t.after(drop);
  const fixture = await paidDdp(db, quantity);
  const { order, port } = fixture;
  const { orgId } = order;
  await db.update(shops).set({ holdHighRiskOrders: false }).where(eq(shops.orgId, orgId));
  await db.insert(checkoutSettings).values({ orgId, autoFulfill: "ALL" }).onConflictDoUpdate({
    target: checkoutSettings.orgId, set: { autoFulfill: "ALL" },
  });
  const sweep = () => withLandedCostPort(port, () => sweepLandedCost(db, orgId));
  const holds = () => db.select().from(fulfillmentHolds).where(and(eq(fulfillmentHolds.orgId, orgId), isNull(fulfillmentHolds.releasedAt)));
  const count = async () => (await db.select().from(fulfillments).where(eq(fulfillments.orgId, orgId))).length;
  const fresh = async () => (await db.select().from(orders).where(eq(orders.orgId, orgId)))[0];
  const [gate] = await holds();
  assert.equal(gate.handle, "landed_cost:zonos");
  assert.equal(gate.heldBy, "archway:gate");
  const clean = async () => assert.deepEqual(await checkInvariants(pool), []);
  return { ...fixture, db, orgId, sweep, holds, count, fresh, gate, clean };
}

test("multi-shop replay commits each shop's paid DDP order once and releases both holds", async t => {
  const { db, deps, port, fake, order } = await world(t);
  const second = await payDdpCart(db, { ...await zonosCart(db), port, fake });
  const app = cronRoutes(db, deps, "test-cron");
  const replay = () => withLandedCostPort(port, () => app.request(REPLAY_CRON_PATH, {
    headers: { authorization: "Bearer test-cron" },
  }));
  assert.equal((await replay()).status, 200);
  for (const id of [order.id, second.order.id]) {
    const [commit] = await db.select().from(ops).where(and(eq(ops.orderId, id), eq(ops.operation, "commit")));
    assert.equal(commit.state, "confirmed");
  }
  assert.deepEqual(await db.select().from(fulfillmentHolds).where(isNull(fulfillmentHolds.releasedAt)), []);
  assert.equal((await replay()).status, 200);
  assert.equal(fake.requests.filter(r => r.operationName === "OrderCreate").length, 2);
});

test("a failed finish backs off the claimed commit for five minutes", async t => {
  const { db, order, sweep } = await world(t);
  await db.execute(sql`alter table ${ops} add constraint fail_finish check (operation <> 'commit' or state <> 'confirmed')`);
  const start = Date.now();
  await sweep();
  const [op] = await db.select().from(ops).where(and(eq(ops.orderId, order.id), eq(ops.operation, "commit")));
  assert.equal(op.state, "sent");
  assert.ok(op.nextDueAt && op.nextDueAt.getTime() >= start + 300_000);
  assert.equal(op.nextDueAt.getTime(), op.updatedAt.getTime() + 300_000);
});

test("a malformed drawback refund ID backs off after a failed claim", async t => {
  const { db, order, sweep } = await world(t);
  const key = "drawback:invalid-uuid";
  const [before] = await db.update(ops).set({ operation: "drawback", operationKey: key, nextDueAt: new Date(0) })
    .where(and(eq(ops.orderId, order.id), eq(ops.operation, "commit"))).returning();
  await sweep();
  const [op] = await db.select().from(ops).where(eq(ops.operationKey, key));
  assert.equal(op.state, "prepared");
  assert.equal(op.attemptFence, before.attemptFence);
  assert.ok(op.nextDueAt && op.nextDueAt.getTime() > Date.now());
});

test("I-B1 and I-B2 partition consumption tax and include each collected component once", () => {
  for (let i = 1n; i <= 100n; i++) {
    const components = { dutyMinor: i, importTaxMinor: 17n, customsFeeMinor: 3n };
    const input = { ...components, landedCostMode: "ddp" as const, taxMinor: 0n, taxMode: "none" as const };
    assertNoDoubleTaxation(input);
    assert.throws(() => assertNoDoubleTaxation({ ...input, taxMinor: 1n }));
    assert.throws(() => assertNoDoubleTaxation({ ...input, landedCostMode: "dap" }));
    assert.equal(computeLandedCostOrderTotal({ ...input, subtotalMinor: 100n, discountMinor: 7n, shippingMinor: 10n }), sumMinor([123n, i]));
  }
});

for (const operation of ["cancel", "drawback"] as const) {
  test(`a failed ${operation} does not prevent the next commit in the same sweep`, async t => {
    const w = await world(t);
    const operationKey = operation === "cancel" ? `cancel:${w.order.id}` : "drawback:invalid:1:0";
    await w.db.insert(ops).values({ ...identity(w.order), operation, operationKey, requestDigest: digest(operationKey),
      state: "prepared", nextDueAt: new Date(0) });
    const port = { ...w.port, findOrder: async () => { throw new Error("lookup failed"); } };
    await withLandedCostPort(port, () => sweepLandedCost(w.db, w.orgId));
    const [first] = await w.db.select().from(ops).where(eq(ops.operationKey, operationKey));
    assert.equal(first.state, operation === "cancel" ? "unknown" : "prepared");
    if (operation === "cancel") assert.equal(first.lastErrorCode, "transport");
    assert.ok((await w.fresh()).landedCostOrderRef);
    assert.equal(w.fake.orders.size, 1);
  });
}

test("an unknown commit is looked up and releases once, even across competing workers", async t => {
  const w = await world(t);
  w.fake.failNext = "lose_response";
  await w.sweep();
  assert.equal(w.fake.orders.size, 1);
  assert.equal(await w.count(), 0);
  const [unknown] = await w.db.update(ops).set({ nextDueAt: new Date(0) }).where(eq(ops.state, "unknown")).returning();
  assert.equal(unknown.operation, "commit");
  await w.db.update(landedCostQuotes).set({ expiresAt: new Date(0) }).where(eq(landedCostQuotes.id, w.order.landedCostQuoteId!));
  await Promise.all([w.sweep(), w.sweep()]);
  assert.equal(w.fake.requests.filter(r => r.operationName === "OrderCreate").length, 1);
  assert.ok((await w.fresh()).landedCostOrderRef);
  assert.equal(await w.count(), 1);
  await w.clean();
});

test("failed commit, refund and audited DAP waive release once, including after a late confirmation", async t => {
  const w = await world(t);
  const { db, order, orgId } = w;
  w.fake.failNext = 400;
  await w.sweep();
  assert.match((await w.fresh()).attentionReason ?? "", /landed_cost/);
  await w.clean();
  const waive = (refundId: string) => db.transaction(tx => waiveLandedCostGate(tx, order, {
    actor: "operator", reason: "buyer accepted DAP", refundId, dapDisclosedAt: new Date(),
  }));
  await assert.rejects(waive(randomUUID()), { status: 409 });
  assert.equal(await w.count(), 0);
  await refundOrder(db, w.stripe, orgId, randomUUID(), { idOrNumber: order.id, reason: "DAP",
    amountMinor: Number(landedMinor(order)), dutyMinor: Number(order.dutyMinor), importTaxMinor: Number(order.importTaxMinor),
    customsFeeMinor: Number(order.customsFeeMinor) }, true);
  const [refund] = await db.select().from(refunds).where(eq(refunds.orgId, orgId));
  assert.equal(refund.status, "succeeded");
  await assert.rejects(db.transaction(tx => waiveLandedCostGate(tx, order, {
    actor: "operator", reason: " ", refundId: refund.id, dapDisclosedAt: new Date(),
  })), { status: 400 });
  await waive(refund.id);
  const [audit] = await db.select().from(ops).where(eq(ops.operation, "waive"));
  assert.deepEqual([audit.waivedBy, audit.waiveReason, audit.waiveRefundId, audit.state], ["operator", "buyer accepted DAP", refund.id, "confirmed"]);
  assert.ok(audit.dapDisclosedAt && audit.dapDisclosedAt <= audit.createdAt);
  await assert.rejects(db.transaction(tx => releaseFulfillmentOrderHold(tx, orgId, w.gate.fulfillmentOrderId,
    { handle: w.gate.handle }, "public", new Date())), { status: 409 });
  assert.equal(await w.count(), 1);
  await assert.rejects(waive(refund.id), { status: 409 });
  await db.transaction(async tx => {
    const current = await lockOrder(tx, orgId, order.id);
    assert.equal(await landedCostGate(tx, current), "satisfied");
    await syncFulfillmentOrders(tx, current, new Date());
    await tx.update(ops).set({ state: "confirmed", remoteId: "late" }).where(eq(ops.operation, "commit"));
    await processPaidOrder(tx, current, true);
  });
  await w.sweep();
  assert.equal((await w.holds()).length, 0);
  assert.equal(await w.count(), 1);
  await w.clean();
});

test("expired commit stays held until re-commit with the same buyer total", async t => {
  const w = await world(t);
  await w.db.update(ops).set({ createdAt: new Date(0) }).where(eq(ops.operation, "commit"));
  await w.sweep();
  assert.equal(await w.count(), 0);
  assert.equal(w.fake.orders.size, 0);
  const increased = { ...w.port, quote: async (...args: Parameters<typeof w.port.quote>) => {
    const result = await w.port.quote(...args);
    if (result.ok) result.value.customsFeeMinor = sumMinor([result.value.customsFeeMinor, 25n]);
    return result;
  } };
  const quote = await withLandedCostPort(increased, () => w.db.transaction(tx => requoteAndRecommitLandedCost(tx, w.order)));
  const [prepared] = await w.db.select().from(ops).where(eq(ops.state, "prepared"));
  assert.equal(prepared.operationKey, `commit:${w.order.id}:${quote.id}:25`);
  assert.notEqual(quote.id, w.order.landedCostQuoteId);
  await w.sweep();
  await w.sweep();
  assert.equal((await w.fresh()).totalMinor, w.order.totalMinor);
  assert.equal(await w.count(), 1);
  await w.clean();
});

test("gate handles are reserved and cannot be released alongside ten merchant holds", async t => {
  for (const handle of [" LaNdEd_CoSt:zonos ", " FRAUD:review"]) {
    assert.throws(() => holdInput({ reason: "other", handle }), { status: 400, field: ["handle"], code: "RESERVED" });
  }
  const { db, orgId, gate, holds } = await world(t);
  const fo = gate.fulfillmentOrderId;
  const refuse = (input: Parameters<typeof releaseFulfillmentOrderHold>[3]) => assert.rejects(
    db.transaction(tx => releaseFulfillmentOrderHold(tx, orgId, fo, input, "public", new Date())),
    { status: 409, code: "GATE_HOLD_MANAGED" });
  await refuse({});
  await refuse({ handle: gate.handle });
  await db.update(fulfillmentHolds).set({ externalId: "external-gate" }).where(eq(fulfillmentHolds.id, gate.id));
  await refuse({ externalId: "external-gate" });
  await refuse({ holdIds: [String(gate.legacyId)] });
  const place = (handle: string) => db.transaction(tx => holdFulfillmentOrder(tx, orgId, fo, holdInput({ reason: "other", handle }), "app", new Date()));
  for (let i = 0; i < 10; i++) await place(String(i));
  await assert.rejects(place("extra"), { code: "FULFILLMENT_ORDER_HOLD_LIMIT_REACHED" });
  const merchant = (await holds()).find(h => h.handle === "0")!;
  await refuse({ holdIds: [merchant.id, gate.id] });
  assert.equal((await holds()).length, 11);
});

test("a second location assigned during sync enters on_hold in the same transaction", async t => {
  const { db, orgId, order, shop } = await world(t, 2);
  await db.transaction(async tx => {
    const current = await lockOrder(tx, orgId, order.id);
    const locationId = randomUUID(), variantId = shop.A.id;
    await tx.insert(locations).values({ orgId, id: locationId, name: "Second" });
    await tx.insert(inventoryLevels).values({ orgId, variantId, locationId, onHand: 1 });
    await move(tx, orgId, { variantId, locationId: shop.locationId, committed: -1, reason: "order_cancelled", refType: "order", refId: order.id });
    await move(tx, orgId, { variantId, locationId, committed: 1, reason: "order_placed", refType: "order", refId: order.id });
    await tx.update(fulfillmentOrderLines).set({ quantity: 1 }).where(eq(fulfillmentOrderLines.orgId, orgId));
    const synced = await syncFulfillmentOrders(tx, current, new Date());
    assert.deepEqual(synced.created.map(fo => fo.status), ["on_hold"]);
    assert.deepEqual(synced.fulfillmentOrders.map(fo => fo.status), ["on_hold", "on_hold"]);
  });
});

test("unknown commits back off without creating during a failed lookup", async t => {
  const w = await world(t);
  await w.db.update(landedCostQuotes).set({ expiresAt: new Date(Date.now() + 6 * 3600_000) })
    .where(eq(landedCostQuotes.id, w.order.landedCostQuoteId!));
  for (const minutes of [1, 5, 30, 120, 120]) {
    w.fake.failNext = 503;
    await w.sweep();
    const [op] = await w.db.select().from(ops).where(eq(ops.operation, "commit"));
    assert.equal(op.state, "unknown");
    assert.equal(op.nextDueAt!.getTime() - op.updatedAt.getTime(), minutes * 60_000);
    const calls = w.fake.calls;
    await w.sweep();
    assert.equal(w.fake.calls, calls);
    await w.db.update(ops).set({ nextDueAt: new Date(0) }).where(eq(ops.operation, "commit"));
  }
  assert.equal(w.fake.orders.size, 0);
  assert.equal(await w.count(), 0);
  await w.sweep();
  assert.deepEqual(w.fake.requests.slice(-2).map(r => r.operationName), ["OrderFind", "OrderCreate"]);
  assert.equal(await w.count(), 1);
});

test("waiving an unknown remote commit cancels it by reference without sending another create", async t => {
  const w = await world(t);
  const { db, order, orgId } = w;
  w.fake.failNext = "lose_response";
  await w.sweep();
  await refundOrder(db, w.stripe, orgId, randomUUID(), { idOrNumber: order.id, reason: "DAP",
    amountMinor: Number(landedMinor(order)), dutyMinor: Number(order.dutyMinor), importTaxMinor: Number(order.importTaxMinor),
    customsFeeMinor: Number(order.customsFeeMinor) }, true);
  const [refund] = await db.select().from(refunds).where(eq(refunds.orgId, orgId));
  await db.transaction(tx => waiveLandedCostGate(tx, order, {
    actor: "staff", reason: "DAP disclosed", refundId: refund.id, dapDisclosedAt: new Date(),
  }));
  await w.sweep();
  assert.deepEqual(w.fake.requests.slice(-3).map(r => r.operationName), ["OrderCreate", "OrderFind", "OrderCancel"]);
  assert.equal([...w.fake.orders.values()][0].status, "CANCELED");
  assert.equal(await w.count(), 1);
  await w.clean();
});

async function gateAdmin(t: TestContext) {
  const w = await world(t);
  const { db, orgId, order } = w;
  const principalId = randomUUID();
  const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Operator", principalId });
  const shared = randomUUID();
  const app = adminRoutes(db, { token: shared, tokenOrgId: orgId, tokenWrites: true });
  const post = (action: "waive" | "recommit", body?: unknown, key: string | null = owner.key, id = order.id, idempotencyKey?: string) =>
    withLandedCostPort(w.port, () => app.request(`/admin/v1/orgs/${orgId}/orders/${id}/landed-cost/${action}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key && { authorization: `Bearer ${key}` }),
        ...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
      },
      body: JSON.stringify(body),
    }));
  const snapshot = async () => ({
    operations: await db.select().from(ops).where(eq(ops.orderId, order.id)).orderBy(ops.operationKey),
    holds: await db.select().from(fulfillmentHolds).where(eq(fulfillmentHolds.orderId, order.id)).orderBy(fulfillmentHolds.id),
    fulfillments: await db.select().from(fulfillments).where(eq(fulfillments.orderId, order.id)),
  });
  const postOnce = async (action: "waive" | "recommit", body?: unknown) => {
    const key = randomUUID();
    const send = (idempotencyKey: string) => post(action, body, owner.key, order.id, idempotencyKey);
    const first = await send(key);
    assert.equal(first.status, 200);
    const receipt = await first.json();
    const assertReplay = async () => {
      const before = await snapshot();
      assert.equal(before.fulfillments.length, 1);
      assert.deepEqual(await w.holds(), []);
      const replay = await send(key);
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), receipt);
      assert.deepEqual(await snapshot(), before);
      assert.equal((await send(randomUUID())).status, 409);
      assert.deepEqual(await snapshot(), before);
    };
    return { receipt, assertReplay };
  };
  return { ...w, post, postOnce, owner, principalId, shared };
}

test("landed cost routes require a person, reject actor input and hide other shops' orders", async t => {
  const { db, orgId, post, owner, shared } = await gateAdmin(t);
  const agent = await createKey(db, { orgId, kind: "agent", display: "Agent", onBehalfOf: owner.id });
  const other = await paidDdp(db);
  const valid = { reason: "DAP disclosed", refundId: randomUUID(), dapDisclosedAt: new Date().toISOString() };
  for (const action of ["waive", "recommit"] as const) {
    const body = action === "waive" ? valid : {};
    assert.equal((await post(action, body, null)).status, 401);
    assert.equal((await post(action, body, agent.key)).status, 403);
    assert.equal((await post(action, body, shared)).status, 403);
    assert.equal((await post(action, { ...body, actor: owner.id })).status, 400);
    assert.equal((await post(action, body, owner.key, randomUUID())).status, 404);
    assert.equal((await post(action, body, owner.key, other.order.id)).status, 404);
    assert.equal((await post(action, body)).status, 409);
  }
  for (const bad of [{ reason: " " }, { refundId: "invalid" }, { dapDisclosedAt: "2025-01-01" },
    { dapDisclosedAt: "2025-02-30T00:00:00Z" }, { dapDisclosedAt: "invalid" }]) {
    assert.equal((await post("waive", { ...valid, ...bad })).status, 400);
  }
});

test("a person can waive once after the duty refund and the audit records the principal", async t => {
  const w = await gateAdmin(t);
  const { db, order, orgId, post, principalId } = w;
  w.fake.failNext = 400;
  await w.sweep();
  await refundOrder(db, w.stripe, orgId, randomUUID(), { idOrNumber: order.id, reason: "DAP",
    amountMinor: Number(landedMinor(order)), dutyMinor: Number(order.dutyMinor), importTaxMinor: Number(order.importTaxMinor),
    customsFeeMinor: Number(order.customsFeeMinor) }, true);
  const [refund] = await db.select().from(refunds).where(eq(refunds.orderId, order.id));
  const body = { reason: "  DAP disclosed  ", refundId: refund.id, dapDisclosedAt: new Date().toISOString() };
  const { assertReplay } = await w.postOnce("waive", body);
  const [audit] = await db.select().from(ops).where(eq(ops.operation, "waive"));
  assert.deepEqual([audit.waivedBy, audit.waiveReason, audit.waiveRefundId], [principalId, "DAP disclosed", refund.id]);
  await assertReplay();
  assert.equal((await post("recommit")).status, 409);
  await w.clean();
});

test("a person can recommit a refused DDP order with an empty body once the provider accepts the quote", async t => {
  const w = await gateAdmin(t);
  w.fake.failNext = 400;
  await w.sweep();
  w.fake.failNext = 400;
  assert.equal((await w.post("recommit", {})).status, 409);
  const { receipt, assertReplay } = await w.postOnce("recommit");
  const [prepared] = await w.db.select().from(ops).where(eq(ops.state, "prepared"));
  const quoteId = prepared.operationKey.split(":")[2];
  assert.notEqual(quoteId, w.order.landedCostQuoteId);
  assert.deepEqual(receipt, { orderId: w.order.id, actor: w.principalId, quoteId });
  await w.sweep();
  await assertReplay();
  await w.clean();
});
