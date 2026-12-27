import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { withTx } from "../db/client.ts";
import { insertRequest } from "../governance/ledger.ts";
import { lineInspections } from "../orders/state.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { writeDelivery, type DeliveryPlan } from "./delivery.ts";
import { returnCapacity } from "./packages.ts";
import { processReturn, type ProcessPlan } from "./process.ts";
import { disposeReturn, dispositionsOf, type DispositionInput } from "./reverse.ts";
import { createOpenReturn, loadReturn, shippedReturnLines } from "./store.ts";

describe("final decisions on pending return inspections", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("inspection", { stockA: 50 }); });
  after(async () => { await w.done(); });

  async function request(action: "cm.return.delivery_create" | "cm.return.process" | "cm.return.dispose", params: Record<string, unknown>) {
    const { orgId } = w.shop;
    return insertRequest(w.db, "standalone", {
      orgId, action, level: 2, movesMoney: false, params, paramsSha256: randomUUID(),
      requester: { kind: "person", role: "owner", display: "Owner", orgId, id: randomUUID() },
      idempotencyKey: randomUUID(), status: "approved", executor: "commerce", approval: "policy", reason: "Inspect", now: new Date(),
    });
  }

  async function open(quantity: number) {
    const { orgId, A, locationId } = w.shop;
    const order = await w.place([{ variant: A, quantity }]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const [{ fulfillmentId, orderLineId }] = await shippedReturnLines(w.db, orgId, order.id);
    const { return: ret } = await withTx(w.db, tx => createOpenReturn(tx, orgId, {
      orderId: order.id, requestedAt: null, note: null,
      lines: [{ orderLineId, fulfillmentId, quantity, reason: "unwanted", customerNote: null }],
    }, "Owner"));
    const id = ret.id;
    const line = ret.returnLineItems[0].id;
    const item = (quantity: number) => ({ returnLineItemId: line, quantity });
    const inspect = (dispositionType: DispositionInput["dispositionType"], quantity: number): DispositionInput =>
      ({ ...item(quantity), dispositionType, locationId: dispositionType === "RESTOCKED" ? locationId : null });
    const pack = async (expectedVersion: number, quantity: number) => {
      const plan: DeliveryPlan = {
        id, expectedVersion, reverseFulfillmentOrderId: line, items: [item(quantity)],
        deliveryId: null, tracking: null, labelUrl: null, notifyCustomer: false,
      };
      const req = await request("cm.return.delivery_create", plan);
      return withTx(w.db, tx => writeDelivery(tx, orgId, plan, req.id));
    };
    const process = async (expectedVersion: number, quantity: number, dispositions: DispositionInput[]) => {
      const plan: ProcessPlan = { id, expectedVersion, returnLineItems: [item(quantity)], dispositions, note: null, notifyCustomer: false };
      const req = await request("cm.return.process", plan);
      return withTx(w.db, tx => processReturn(tx, orgId, plan, req.id));
    };
    const dispose = async (expectedVersion: number, dispositions: DispositionInput[]) => {
      const req = await request("cm.return.dispose", { id, expectedVersion, dispositions });
      return withTx(w.db, tx => disposeReturn(tx, orgId, id, expectedVersion, dispositions, req.id));
    };
    const history = () => dispositionsOf(w.db, orgId, id);
    const stock = async () => (await w.level(A.id)).on_hand;
    const read = () => loadReturn(w.db, orgId, id);
    const staff = (expectedVersion: number) =>
      w.admin("POST", `/returns/${id}/restock`, { expectedVersion, returnLineItems: [item(1)] });
    return { id, line, order, orderLineId, ret, inspect, pack, process, dispose, history, stock, read, staff };
  }

  test("a split decision retains its original packages and leaves untouched slots for the next inspection", async () => {
    const { orgId } = w.shop;
    const { line, order, orderLineId, ret, inspect, pack, dispose, history, stock } = await open(5);
    const a = await pack(ret.version, 2);
    const b = await pack(a.return.version, 3);
    const first = a.delivery.lines[0].id;
    const second = b.delivery.lines[0].id;
    const initial = await stock();
    const pending = await dispose(b.return.version, [inspect("PROCESSING_REQUIRED", 3)]);
    assert.deepEqual(pending.dispositions.map(d => [d.deliveryLineId, d.quantity]), [[first, 2], [second, 1]]);
    const checkCapacity = async (inspected: number) => {
      const [totals] = await lineInspections(w.db, orgId, order.id);
      assert.equal(totals.quantity, inspected);
      const capacity = await returnCapacity(w.db, orgId, order.id);
      assert.equal(capacity.free.get(orderLineId), 0);
      assert.equal(capacity.reserved.get(line), 5 - inspected);
      assert.deepEqual(capacity.packed.map(p => [p.id, p.quantity, p.shippable]),
        inspected === 5 ? [] : [[second, 5 - inspected, 5 - inspected]]);
    };
    await checkCapacity(3);
    const part = await dispose(pending.return.version, [inspect("RESTOCKED", 1)]);
    await checkCapacity(3);
    assert.equal(await stock(), initial + 1);
    assert.deepEqual(part.dispositions, await history());
    assert.deepEqual(part.dispositions[0], { ...pending.dispositions[0], quantity: 1 });
    assert.equal(part.dispositions[2].deliveryLineId, first);
    await assert.rejects(dispose(pending.return.version, [inspect("MISSING", 1)]), { status: 409 });
    const mixed = await dispose(part.return.version, [inspect("MISSING", 3)]);
    await checkCapacity(4);
    assert.deepEqual(mixed.dispositions, await history());
    assert.deepEqual(mixed.dispositions.map(d => [d.dispositionType, d.deliveryLineId, d.quantity]), [
      ["RESTOCKED", first, 1], ["MISSING", first, 1], ["MISSING", second, 1], ["MISSING", second, 1],
    ]);
    const { rows } = await w.t.pool.query(
      "select quantity, resolves_disposition_id from base.cm__return_dispositions where org_id=$1 and return_line_item_id=$2 order by created_at, position",
      [orgId, line]);
    const [one, two] = pending.dispositions;
    assert.deepEqual(rows.map(r => [r.quantity, r.resolves_disposition_id]), [
      [2, null], [1, null], [1, one.id], [1, one.id], [1, two.id], [1, null],
    ]);
    assert.equal(one.quantity, 2);
    const last = await dispose(mixed.return.version, [inspect("NOT_RESTOCKED", 1)]);
    await checkCapacity(5);
    assert.equal(last.return.status, "OPEN");
    assert.equal(await stock(), initial + 1);
    await assert.rejects(dispose(last.return.version, [inspect("RESTOCKED", 1)]), { code: "INVALID" });
  });

  test("new receipts use fresh units and a failed resolution rolls back stock, history and close events", async () => {
    const { id, ret, inspect, process, dispose, read, history, stock, staff } = await open(2);
    const initial = await stock();
    const closes = (await w.events("returns/close")).length;
    const receipt = await process(ret.version, 1, [inspect("PROCESSING_REQUIRED", 1)]);
    const next = await process((await read()).version, 1, [inspect("NOT_RESTOCKED", 1)]);
    assert.equal(next.closedAt, null);
    assert.deepEqual(next.dispositions[0], receipt.dispositions[0]);
    assert.equal(next.dispositions.length, 2);
    const version = (await read()).version;
    const finish = [inspect("RESTOCKED", 1)];
    await assert.rejects(dispose(version, [...finish, inspect("MISSING", 1)]), { code: "INVALID", index: 1 });
    const req = await request("cm.return.dispose", { id, expectedVersion: version, dispositions: finish });
    await assert.rejects(withTx(w.db, async tx => {
      const saved = await disposeReturn(tx, w.shop.orgId, id, version, finish, req.id);
      assert.equal(saved.return.status, "CLOSED");
      assert.ok(saved.return.closedAt);
      throw new Error("rollback after inspection");
    }), /rollback after inspection/);
    assert.equal((await read()).version, version);
    assert.equal((await w.events("returns/close")).length, closes);
    assert.deepEqual(await history(), next.dispositions);
    assert.equal(await stock(), initial);
    const decided = await staff(version);
    assert.equal(decided.status, 200);
    assert.equal(decided.json.return.status, "CLOSED");
    assert.equal(decided.json.return.version, version + 1);
    assert.deepEqual((await history()).map(d => d.dispositionType), ["NOT_RESTOCKED", "RESTOCKED"]);
    assert.equal(await stock(), initial + 1);
    await assert.rejects(dispose(version, finish), { status: 409 });
    assert.equal((await w.events("returns/close")).length, closes + 1);
  });

  test("staff require a receipt but a reverse inspection can finish before receipt without restocking twice", async () => {
    const { ret, inspect, dispose, process, stock, staff } = await open(1);
    const initial = await stock();
    const pending = await dispose(ret.version, [inspect("PROCESSING_REQUIRED", 1)]);
    assert.equal((await staff(pending.return.version)).status, 409);
    const decided = await dispose(pending.return.version, [inspect("RESTOCKED", 1)]);
    assert.equal(decided.return.status, "OPEN");
    assert.equal(await stock(), initial + 1);
    const closes = (await w.events("returns/close")).length;
    const received = await process(decided.return.version, 1, []);
    assert.ok(received.closedAt);
    assert.deepEqual(received.dispositions, decided.dispositions);
    assert.equal((await w.events("returns/close")).length, closes + 1);
    assert.equal(await stock(), initial + 1);
  });
});
