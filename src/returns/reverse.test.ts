import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { locations } from "../db/schema.ts";
import { insertRequest } from "../governance/ledger.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { disposeReturn, dispositionsOf, type DispositionInput } from "./reverse.ts";
import { createOpenReturn, shippedReturnLines } from "./store.ts";

describe("reverse fulfillment and staff inventory share a quantity cap", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("reversestock", { stockA: 50 }); });
  after(async () => { await w.done(); });

  async function opened(quantity: number) {
    const { orgId, locationId } = w.shop;
    const order = await w.place([{ variant: w.shop.A, quantity }]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const [{ fulfillmentId, orderLineId }] = await shippedReturnLines(w.db, orgId, order.id);
    const { return: ret } = await withTx(w.db, tx => createOpenReturn(tx, orgId, {
      orderId: order.id, requestedAt: null, note: null,
      lines: [{ orderLineId, fulfillmentId, quantity, reason: "unwanted", customerNote: null }],
    }, "Owner"));
    const item = { returnLineItemId: ret.returnLineItems[0].id, quantity: 1 };
    const stock = { ...item, dispositionType: "RESTOCKED" as const, locationId };
    const dispose = async (expectedVersion: number, inputs: DispositionInput[]) => {
      const request = await insertRequest(w.db, "standalone", {
        orgId, action: "cm.return.dispose", level: 2, movesMoney: false, paramsSha256: randomUUID(),
        requester: { kind: "person", role: "owner", display: "Owner", orgId, id: randomUUID() },
        idempotencyKey: randomUUID(), status: "approved", executor: "commerce", approval: "policy", reason: "Inspect", now: new Date(),
        params: { id: ret.id, expectedVersion, dispositions: inputs },
      });
      return withTx(w.db, tx => disposeReturn(tx, orgId, ret.id, expectedVersion, inputs, request.id));
    };
    const history = () => dispositionsOf(w.db, orgId, ret.id);
    const path = `/returns/${ret.id}`;
    const receive = (expectedVersion: number) => w.ok("POST", `${path}/receive`, { expectedVersion, returnLineItems: [{ ...item, quantity }] });
    const staff = (expectedVersion: number) => w.admin("POST", `${path}/restock`, { expectedVersion, returnLineItems: [item] });
    const refundAndRestock = () => w.admin("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
    });
    return { ret, item, stock, path, dispose, history, staff, receive, refundAndRestock };
  }

  async function onHand(locationId = w.shop.locationId) {
    const { rows } = await w.t.pool.query("select on_hand from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = $3",
      [w.shop.orgId, w.shop.A.id, locationId]);
    return rows[0]?.on_hand ?? 0;
  }

  test("split a line across two shelves before receipt, then receipt cannot double the stock", async () => {
    const { stock, dispose, history, receive, staff, ret } = await opened(4);
    const warehouse = randomUUID();
    await w.db.insert(locations).values({ orgId: w.shop.orgId, id: warehouse, name: "Inspection desk", fulfillsOnlineOrders: false });
    const initial = await onHand();
    const before = (await w.events("reverse_fulfillment_orders/dispose")).length;
    const receipt = await dispose(ret.version, [stock, stock, { ...stock, locationId: warehouse }, { ...stock, locationId: null, dispositionType: "MISSING" }]);
    assert.equal(receipt.return.returnLineItems[0].processedQuantity, 0);
    assert.equal(receipt.return.returnLineItems[0].restockedQuantity, 3);
    assert.deepEqual(receipt.dispositions, await history());
    assert.equal(new Set(receipt.dispositions.map(row => row.id)).size, 4);
    assert.deepEqual([await onHand(), await onHand(warehouse)], [initial + 2, 1]);
    const received = await receive(receipt.return.version);
    assert.equal((await staff(received.return.version)).status, 409);
    assert.deepEqual([await onHand(), await onHand(warehouse)], [initial + 2, 1]);
    assert.equal((await w.events("reverse_fulfillment_orders/dispose")).length, before + 1);
  });

  test("a staff restock counts against the reverse line and the final disposition cannot replay on a newer revision", async () => {
    const { ret, receive, staff, stock, dispose, history } = await opened(2);
    const received = await receive(ret.version);
    const restocked = await staff(received.return.version);
    assert.equal(restocked.status, 200);
    const version = restocked.json.return.version;
    const before = await onHand();
    await assert.rejects(dispose(version, [{ ...stock, quantity: 2 }]), { code: "INVALID", field: ["dispositionInputs", "0", "quantity"] });
    const both = await dispose(version, [stock]);
    assert.deepEqual(both.dispositions.map(d => [d.dispositionType, d.locationId]), [["RESTOCKED", stock.locationId], ["RESTOCKED", stock.locationId]]);
    await assert.rejects(dispose(version, [stock]), { status: 409 });
    assert.equal(await onHand(), before + 1);
    assert.deepEqual(await history(), both.dispositions);
  });

  test("a non-stock disposition blocks cancellation and a bad input cannot leave a partial adjustment", async () => {
    const { path, ret, item, stock, dispose, history } = await opened(2);
    const before = await onHand();
    const other = await seedShop(w.db);
    await assert.rejects(dispose(ret.version, [stock, { ...stock, locationId: other.locationId }]),
      { code: "NOT_FOUND", field: ["dispositionInputs", "1", "locationId"] });
    await assert.rejects(dispose(ret.version, [stock, { ...stock, quantity: 2 }]), { code: "INVALID", index: 1, key: "quantity" });
    assert.deepEqual(await history(), []);
    assert.equal(await onHand(), before);
    await dispose(ret.version, [{ ...item, dispositionType: "PROCESSING_REQUIRED", locationId: null }]);
    assert.equal((await w.admin("POST", `${path}/cancel`, {})).status, 409);
    assert.equal((await history()).length, 1);
    assert.equal(await onHand(), before);
  });

  test("a refund cannot restock a line inspected and marked NOT_RESTOCKED", async () => {
    const { item, ret, dispose, refundAndRestock } = await opened(1);
    const before = await onHand();
    await dispose(ret.version, [{ ...item, dispositionType: "NOT_RESTOCKED", locationId: null }]);
    const refund = await refundAndRestock();
    assert.equal(refund.status, 409, JSON.stringify(refund.json));
    assert.equal(await onHand(), before);
  });

  test("a refund that restocked one of two units leaves just one for inspection", async () => {
    const { item, ret, dispose, history, refundAndRestock } = await opened(2);
    const before = await onHand();
    const refund = await refundAndRestock();
    assert.equal(refund.status, 201, JSON.stringify(refund.json));
    const inspected = { ...item, dispositionType: "NOT_RESTOCKED" as const, locationId: null };
    await assert.rejects(dispose(ret.version, [inspected, inspected]), { code: "INVALID", index: 1, key: "quantity" });
    assert.deepEqual(await history(), []);
    const saved = await dispose(ret.version, [inspected]);
    assert.equal(saved.dispositions.length, 1);
    assert.equal(await onHand(), before + 1);
  });

  test("disposal and staff restock cannot both claim the last unit", async () => {
    const { ret, receive, staff, stock, dispose, history } = await opened(1);
    const { return: received } = await receive(ret.version);
    const before = await onHand();
    const [reverse, legacy] = await Promise.all([
      dispose(received.version, [stock]).then(() => 200, error => error.status),
      staff(received.version).then(r => r.status),
    ]);
    assert.deepEqual([reverse, legacy].sort(), [200, 409]);
    assert.equal(await onHand(), before + 1);
    assert.equal((await history()).length, 1);
  });
});
