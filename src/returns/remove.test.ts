import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { insertRequest } from "../governance/ledger.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { writeDelivery, type DeliveryPlan } from "./delivery.ts";
import { removeFromReturn, validateRemovePlan, type RemovePlan } from "./remove.ts";
import { disposeReturn } from "./reverse.ts";
import {
  createOpenReturn, declineReturn, receiveReturn, requestReturn, returnClaims, returnDetail, returnLineCredit,
  shippedReturnLines, transitionReturn,
} from "./store.ts";

describe("removeFromReturn", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("returnremove", { stockA: 80 }); });
  after(async () => { await w.done(); });

  async function opened(quantity: number, options: { tax?: number; codes?: string[] } = {}) {
    const { orgId, A } = w.shop;
    const order = await w.place([{ variant: A, quantity }], options);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const [{ orderLineId, fulfillmentId }] = await shippedReturnLines(w.db, orgId, order.id);
    const open = (units: number) => withTx(w.db, tx => createOpenReturn(tx, orgId, {
      orderId: order.id, requestedAt: null, note: null, returnShippingFee: { amountMinor: 300 },
      lines: [{ orderLineId, fulfillmentId, quantity: units, reason: "unwanted", customerNote: null, restockingFeePercent: 12.5 }],
    }, "Owner"));
    const { return: ret } = await open(quantity);
    const item = { returnLineItemId: ret.returnLineItems[0].id, quantity: 1 };
    const plan: RemovePlan = { id: ret.id, expectedVersion: ret.version, returnLineItems: [item], exchangeLineItems: [] };
    return { order, orderLineId, fulfillmentId, open, item, plan };
  }

  async function request(action: "cm.return.remove" | "cm.return.delivery_create" | "cm.return.dispose", params: Record<string, unknown>) {
    const { orgId } = w.shop;
    return insertRequest(w.db, "standalone", {
      orgId, action, level: 2, movesMoney: false, params, paramsSha256: randomUUID(),
      requester: { kind: "person", role: "owner", display: "Owner", orgId, id: randomUUID() },
      idempotencyKey: randomUUID(), status: "approved", executor: "commerce", approval: "policy", reason: "Inspect", now: new Date(),
    });
  }

  async function remove(plan: RemovePlan) {
    const req = await request("cm.return.remove", plan);
    return withTx(w.db, tx => removeFromReturn(tx, w.shop.orgId, plan, req.id));
  }

  test("successive reductions price the retained units against the original discounted credit", async () => {
    const { plan, open, fulfillmentId } = await opened(3, { codes: ["FIVEOFF"] });
    const read = () => returnDetail(w.db, w.shop.orgId, plan.id);
    const initial = (await read()).lines[0];
    assert.equal(initial.creditMinor, 5500n);
    const first = await remove(plan);
    assert.equal(first.return.financialSummary.returnValueMinor, "3667");
    const partial = (await read()).lines[0];
    assert.equal(returnLineCredit(partial, 1).gross, 1833n);
    const next = await remove({ ...plan, expectedVersion: first.return.version });
    assert.equal(next.return.financialSummary.returnValueMinor, "1833");
    assert.equal(next.return.fees.restockingFeeMinor, "229");
    assert.equal(next.return.fees.returnShippingFeeMinor, "300");
    assert.equal(next.return.financialSummary.netDifferenceMinor, "-1304");
    assert.equal(next.return.returnLineItems[0].restockingFee?.amountMinor, "229");
    const [kept] = (await read()).lines;
    assert.equal(kept.originalQuantity, 3);
    assert.equal(kept.originalCreditMinor, 5500n);
    assert.equal(kept.fulfillmentId, fulfillmentId);
    assert.equal(kept.id, initial.id);
    assert.equal((await open(2)).return.financialSummary.returnValueMinor, "3667");
    await assert.rejects(open(1));
  });

  test("removing the last units closes once, clears charges and releases the shipment", async () => {
    const { plan, open, item } = await opened(1);
    const updates = (await w.events("returns/update")).length;
    const closes = (await w.events("returns/close")).length;
    const { return: ret } = await remove(plan);
    assert.equal(ret.status, "CLOSED");
    assert.ok(ret.closedAt);
    assert.equal(ret.totalQuantity, 0);
    assert.deepEqual(ret.returnLineItems, []);
    assert.equal(ret.fees.restockingFeeMinor, "0");
    assert.equal(ret.fees.returnShippingFeeMinor, "0");
    assert.equal(ret.financialSummary.netDifferenceMinor, "0");
    assert.equal((await w.events("returns/update")).length, updates + 1);
    assert.equal((await w.events("returns/close")).length, closes + 1);
    await assert.rejects(remove({ ...plan, expectedVersion: ret.version }), { code: "INVALID_STATE" });
    await assert.rejects(withTx(w.db, tx => transitionReturn(tx, w.shop.orgId, plan.id, "cm.return.reopen", ret.version)), { code: "INVALID_STATE" });
    const { rows } = await w.t.pool.query("select quantity, original_quantity, credit_minor from base.cm__return_lines where org_id=$1 and id=$2", [w.shop.orgId, item.returnLineItemId]);
    assert.deepEqual(rows, [{ quantity: 0, original_quantity: 1, credit_minor: "0" }]);
    assert.equal((await open(1)).return.totalQuantity, 1);
  });

  test("removing the shipment's first line preserves its ID when packing the remaining line", async () => {
    const { orgId, A, B } = w.shop;
    const order = await w.place([{ variant: A, quantity: 2 }, { variant: B, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const shipped = await shippedReturnLines(w.db, orgId, order.id);
    const { return: ret } = await withTx(w.db, tx => createOpenReturn(tx, orgId, {
      orderId: order.id, requestedAt: null, note: null,
      lines: shipped.map(({ orderLineId, fulfillmentId, quantity }) => ({
        orderLineId, fulfillmentId, quantity, reason: "unwanted", customerNote: null, restockingFeePercent: 10,
      })),
    }, "Owner"));
    const [first, second] = ret.returnLineItems;
    const removed = { returnLineItemId: first.id, quantity: 2 };
    const retained = { returnLineItemId: second.id, quantity: 1 };
    const changed = await remove({
      id: ret.id, expectedVersion: ret.version, returnLineItems: [removed, retained], exchangeLineItems: [],
    });
    assert.equal(changed.return.status, "OPEN");
    assert.equal(changed.return.totalQuantity, 1);
    assert.equal(changed.return.returnLineItems[0].id, second.id);
    assert.equal(changed.return.financialSummary.returnValueMinor, second.lineItem!.unitPriceMinor);
    assert.equal(changed.return.fees.restockingFeeMinor, changed.return.returnLineItems[0].restockingFee?.amountMinor);
    await assert.rejects(withTx(w.db, tx => receiveReturn(tx, orgId, ret.id, changed.return.version, [removed])), { status: 404 });
    const plan: DeliveryPlan = {
      id: ret.id, expectedVersion: changed.return.version, reverseFulfillmentOrderId: first.id,
      items: [], deliveryId: null, tracking: { number: "P2", url: null }, labelUrl: null, notifyCustomer: false,
    };
    const req = await request("cm.return.delivery_create", plan);
    const packed = await withTx(w.db, tx => writeDelivery(tx, orgId, plan, req.id));
    assert.equal(packed.delivery.reverseFulfillmentOrderId, first.id);
    assert.deepEqual(packed.delivery.lines.map(({ returnLineItemId, quantity }) => ({ returnLineItemId, quantity })), [retained]);
  });

  test("invalid batches and unsupported exchanges leave no partial edits or events", async () => {
    const { plan, item } = await opened(3);
    const updates = (await w.events("returns/update")).length;
    assert.throws(() => validateRemovePlan({ ...plan, returnLineItems: [] }), { code: "BLANK" });
    assert.throws(() => validateRemovePlan({ ...plan, returnLineItems: [{ ...item, quantity: 0 }] }), { code: "INVALID" });
    assert.throws(() => validateRemovePlan({ ...plan, returnLineItems: [item, item] }), { code: "INVALID", field: ["returnLineItems", "1", "returnLineItemId"] });
    await assert.rejects(remove({ ...plan, exchangeLineItems: [{ exchangeLineItemId: randomUUID(), quantity: 1 }] }), { code: "FEATURE_NOT_ENABLED" });
    await assert.rejects(remove({ ...plan, returnLineItems: [item, { ...item, returnLineItemId: randomUUID() }] }),
      { code: "NOT_FOUND", field: ["returnLineItems", "1", "returnLineItemId"] });
    await assert.rejects(remove({ ...plan, returnLineItems: [{ ...item, quantity: 4 }] }), { code: "INVALID", field: ["returnLineItems", "0", "quantity"] });
    const req = await request("cm.return.remove", plan);
    await assert.rejects(withTx(w.db, async tx => {
      await removeFromReturn(tx, w.shop.orgId, plan, req.id);
      throw new Error("abort write");
    }), /abort write/);
    const detail = await returnDetail(w.db, w.shop.orgId, plan.id);
    assert.equal(detail.ret.version, plan.expectedVersion);
    assert.equal(detail.lines[0].quantity, 3);
    assert.equal(detail.lines[0].originalQuantity, null);
    assert.equal((await w.events("returns/update")).length, updates);
  });

  test("competing requests at one version apply just one reduction", async () => {
    const { plan } = await opened(3);
    const results = await Promise.allSettled([remove(plan), remove(plan)]);
    const successes = results.filter(r => r.status === "fulfilled");
    assert.equal(successes.length, 1);
    assert.equal(successes[0].value.return.totalQuantity, 2);
    const lost = results.find(r => r.status === "rejected")!;
    assert.equal(lost.reason.code, "INVALID_STATE");
    const after = await returnDetail(w.db, w.shop.orgId, plan.id);
    assert.equal(after.ret.version, plan.expectedVersion + 1);
    assert.equal(after.lines[0].quantity, 2);
  });

  test("a packed but missing unit is removable while earlier receipts and inspections are protected", async () => {
    const { orgId } = w.shop;
    const { plan, item, open } = await opened(3);
    const arrived = await withTx(w.db, tx => receiveReturn(tx, orgId, plan.id, plan.expectedVersion, [item]));
    const delivery: DeliveryPlan = {
      id: plan.id, expectedVersion: arrived.return.version, reverseFulfillmentOrderId: item.returnLineItemId,
      items: [{ ...item, quantity: 2 }], deliveryId: null, tracking: { number: "P1", url: null }, labelUrl: null, notifyCustomer: false,
    };
    const shipment = await request("cm.return.delivery_create", delivery);
    const packed = await withTx(w.db, tx => writeDelivery(tx, orgId, delivery, shipment.id));
    const dispositions = [{ ...item, quantity: 2, dispositionType: "NOT_RESTOCKED" as const, locationId: null }];
    const req = await request("cm.return.dispose", { id: plan.id, expectedVersion: packed.return.version, dispositions });
    const inspected = await withTx(w.db, tx => disposeReturn(tx, orgId, plan.id, packed.return.version, dispositions, req.id));
    const inventory = await w.level(w.shop.A.id);
    const changed = await remove({ ...plan, expectedVersion: inspected.return.version });
    assert.equal(changed.return.totalQuantity, 2);
    assert.equal(changed.return.returnLineItems[0].processedQuantity, 1);
    assert.deepEqual(changed.deliveries, [packed.delivery]);
    assert.deepEqual(changed.dispositions.map(d => [d.deliveryLineId, d.quantity]), [[null, 1], [packed.delivery.lines[0].id, 1]]);
    await assert.rejects(remove({ ...plan, expectedVersion: changed.return.version }), { code: "NOT_EDITABLE" });
    assert.deepEqual(await w.level(w.shop.A.id), inventory);
    assert.equal((await open(1)).return.totalQuantity, 1);
  });

  test("authority is checked again after an app loses its grant", async () => {
    const { orgId } = w.shop;
    const { plan } = await opened(1);
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const installer = { display: "Owner", keyId: owner.id };
    const app = await withTx(w.db, async tx => {
      const registration = await createApp(tx, orgId, { title: "Returns", kind: "custom", scopes: ["write_returns"] }, "tests");
      const { installation } = await installApp(tx, orgId, registration.id, ["write_returns"], installer, { merge: false });
      return { appId: registration.id, installationId: installation.id, title: registration.title, clientId: registration.clientId };
    });
    const req = await request("cm.return.remove", plan);
    await withTx(w.db, tx => installApp(tx, orgId, app.appId, ["read_returns"], installer, { merge: false }));
    await assert.rejects(withTx(w.db, tx => removeFromReturn(tx, orgId, plan, req.id, app)), { status: 403 });
    assert.equal((await returnDetail(w.db, orgId, plan.id)).ret.version, plan.expectedVersion);
  });

  test("the processed prefix survives a reduction and refund settlement prevents further edits to that line", async () => {
    const { orgId } = w.shop;
    const { plan, item } = await opened(3);
    const arrived = await withTx(w.db, tx => receiveReturn(tx, orgId, plan.id, plan.expectedVersion, [item]));
    const next = { ...plan, expectedVersion: arrived.return.version };
    await assert.rejects(remove({ ...next, returnLineItems: [{ ...item, quantity: 3 }] }), { code: "NOT_EDITABLE" });
    const changed = await remove(next);
    assert.equal(changed.return.returnLineItems[0].processedQuantity, 1);
    assert.equal(changed.return.totalQuantity, 2);
    await w.ok("POST", `/returns/${plan.id}/refund`, {}, 201);
    const before = await returnDetail(w.db, orgId, plan.id);
    assert.equal(before.ret.status, "open");
    await assert.rejects(remove({ ...plan, expectedVersion: before.ret.version }), { code: "NOT_EDITABLE" });
    assert.deepEqual(await returnDetail(w.db, orgId, plan.id), before);
  });

  test("a direct refund prevents releasing its unit from the original return", async () => {
    const { plan, order, orderLineId, item } = await opened(2);
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
    }, 201);
    await assert.rejects(remove({ ...plan, returnLineItems: [{ ...item, quantity: 2 }] }), { code: "NOT_EDITABLE" });
    const { return: ret } = await remove(plan);
    assert.equal(ret.totalQuantity, 1);
    await assert.rejects(remove({ ...plan, expectedVersion: ret.version }), { code: "NOT_EDITABLE" });
  });

  for (const restockType of ["RETURN", "NO_RESTOCK"]) {
    test(`an inspected unit and a direct ${restockType} refund reserve the correct physical quantity`, async () => {
      const { orgId } = w.shop;
      const { plan, order, orderLineId, item, open } = await opened(2);
      const arrived = await withTx(w.db, tx => receiveReturn(tx, orgId, plan.id, plan.expectedVersion, [item]));
      const restocked = await w.ok("POST", `/returns/${plan.id}/restock`, {
        expectedVersion: arrived.return.version, returnLineItems: [item],
      });
      await w.ok("POST", `/orders/${order.number}/refunds`, {
        refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType }],
      }, 201);
      const inventory = await w.level(w.shop.A.id);
      const next = { ...plan, expectedVersion: restocked.return.version };
      if (restockType === "RETURN") {
        await assert.rejects(remove(next), { code: "NOT_EDITABLE" });
        await assert.rejects(open(1));
      } else {
        assert.equal((await remove(next)).return.totalQuantity, 1);
        assert.equal((await open(1)).return.totalQuantity, 1);
      }
      assert.deepEqual(await w.level(w.shop.A.id), inventory);
    });
  }

  test("a direct restock and another return's inspection share the order line's physical limit", async () => {
    const { orgId } = w.shop;
    const { plan, order, orderLineId, item, open } = await opened(3);
    const first = await remove({ ...plan, returnLineItems: [{ ...item, quantity: 2 }] });
    const { return: second } = await open(2);
    const arrived = await withTx(w.db, tx => receiveReturn(tx, orgId, plan.id, first.return.version, [item]));
    await w.ok("POST", `/returns/${plan.id}/restock`, {
      expectedVersion: arrived.return.version, returnLineItems: [item],
    });
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
    }, 201);
    const reduce = (quantity: number) => remove({
      id: second.id, expectedVersion: second.version, exchangeLineItems: [],
      returnLineItems: [{ returnLineItemId: second.returnLineItems[0].id, quantity }],
    });
    await assert.rejects(reduce(2), { code: "NOT_EDITABLE" });
    assert.equal((await reduce(1)).return.totalQuantity, 1);
    assert.equal((await open(1)).return.totalQuantity, 1);
    await assert.rejects(open(1));
  });

  for (const action of ["cancel", "decline"]) {
    test(`a ${action} leaves the physical refund claimed, including after a later return`, async () => {
      const { orgId } = w.shop;
      const { plan, order, orderLineId, item, open, fulfillmentId } = await opened(3);
      const first = await remove({ ...plan, returnLineItems: [{ ...item, quantity: 2 }] });
      const { return: second } = action === "cancel" ? await open(1) : await withTx(w.db, tx => requestReturn(tx, orgId, {
        orderId: order.id, requestedAt: null, note: null,
        lines: [{ orderLineId, fulfillmentId, quantity: 1, reason: "unwanted", customerNote: null }],
      }, "Owner"));
      const arrived = await withTx(w.db, tx => receiveReturn(tx, orgId, plan.id, first.return.version, [item]));
      await w.ok("POST", `/returns/${plan.id}/restock`, {
        expectedVersion: arrived.return.version, returnLineItems: [item],
      });
      await w.ok("POST", `/orders/${order.number}/refunds`, {
        refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
      }, 201);
      if (action === "cancel") {
        await withTx(w.db, tx => transitionReturn(tx, orgId, second.id, "cm.return.cancel", second.version));
      } else {
        await withTx(w.db, tx => declineReturn(tx, orgId, second.id, { reason: "other", note: null }));
      }
      const used = async () => (await returnClaims(w.db, orgId, order.id)).claimed.get(orderLineId)?.used;
      assert.equal(await used(), 2);
      assert.equal((await open(1)).return.totalQuantity, 1);
      assert.equal(await used(), 3);
      await assert.rejects(open(1));
    });
  }

  test("tax is rounded independently, preserving the exact received credit after two reductions", async () => {
    const { orgId } = w.shop;
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [orgId]);
    const { plan, item, open } = await opened(3, { tax: 100 });
    const arrived = await withTx(w.db, tx => receiveReturn(tx, orgId, plan.id, plan.expectedVersion, [item]));
    const before = (await returnDetail(w.db, orgId, plan.id)).lines[0];
    assert.deepEqual(returnLineCredit(before), { gross: 2033n, tax: 33n });
    const first = await remove({ ...plan, expectedVersion: arrived.return.version });
    assert.equal(first.return.financialSummary.returnValueMinor, "4067");
    await remove({ ...plan, expectedVersion: first.return.version });
    const retained = (await returnDetail(w.db, orgId, plan.id)).lines[0];
    assert.equal(retained.originalCreditTaxMinor, 100n);
    assert.equal(retained.creditTaxMinor, 33n);
    assert.equal(retained.creditMinor, 2033n);
    assert.deepEqual(returnLineCredit(retained), returnLineCredit(before));
    assert.equal((await open(2)).return.financialSummary.returnValueMinor, "4067");
  });
});
