import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { insertRequest } from "../governance/ledger.ts";
import type { AppActor } from "../governance/port.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { deliveriesOf, writeDelivery, type DeliveryPlan } from "./delivery.ts";
import { disposeReturn } from "./reverse.ts";
import { createOpenReturn, loadReturn, receiveReturn, shippedReturnLines } from "./store.ts";

describe("reverse delivery packages", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("reversepackages", { stockA: 70 }); });
  after(async () => { await w.done(); });
  const topic = "reverse_deliveries/attach_deliverable";

  async function opened(count: number, split = false) {
    const { orgId, A, B } = w.shop;
    const order = await w.place([{ variant: A, quantity: count }, { variant: B, quantity: 1 }]);
    if (split) {
      const { rows } = await w.t.pool.query("select id, quantity from base.cm__order_lines where org_id=$1 and order_id=$2", [orgId, order.id]);
      for (const line of rows) {
        await w.ok("POST", `/orders/${order.id}/fulfillments`, { lines: [{ orderLineId: line.id, quantity: line.quantity }] }, 201);
      }
    } else {
      await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    }
    const shipped = await shippedReturnLines(w.db, orgId, order.id);
    assert.equal(new Set(shipped.map(s => s.fulfillmentId)).size, split ? 2 : 1);
    const { return: ret } = await withTx(w.db, tx => createOpenReturn(tx, orgId, {
      orderId: order.id, requestedAt: null, note: null,
      lines: shipped.map(({ orderLineId, fulfillmentId, quantity }) => ({ orderLineId, fulfillmentId, quantity, reason: "unwanted", customerNote: null })),
    }, "Owner"));
    const items = ret.returnLineItems.map(line => ({ returnLineItemId: line.id, quantity: line.quantity }));
    const first = items.find(item => item.quantity === count)!;
    const second = items.find(item => item !== first)!;
    const plan: DeliveryPlan = {
      id: ret.id, expectedVersion: ret.version, reverseFulfillmentOrderId: split ? first.returnLineItemId : items[0].returnLineItemId,
      items: [], deliveryId: null, tracking: { number: "1Z999AA10123456784", url: null },
      labelUrl: "https://returns.example.test/label", notifyCustomer: false,
    };
    const read = () => deliveriesOf(w.db, orgId, plan.id);
    return { plan, first, second, read, order };
  }

  async function request(action: "cm.return.delivery_create" | "cm.return.delivery_update" | "cm.return.dispose", params: Record<string, unknown>) {
    const { orgId } = w.shop;
    return insertRequest(w.db, "standalone", {
      orgId, action, level: 2, movesMoney: false, params, paramsSha256: randomUUID(),
      requester: { kind: "person", role: "owner", display: "Owner", orgId, id: randomUUID() },
      idempotencyKey: randomUUID(), status: "approved", executor: "commerce", approval: "policy", reason: "Inspect", now: new Date(),
    });
  }
  async function write(plan: DeliveryPlan, app?: AppActor) {
    const req = await request(plan.deliveryId ? "cm.return.delivery_update" : "cm.return.delivery_create", plan);
    return withTx(w.db, tx => writeDelivery(tx, w.shop.orgId, plan, req.id, app));
  }

  async function dispose(plan: DeliveryPlan, item: DeliveryPlan["items"][number], expectedVersion: number) {
    const dispositions = [{ ...item, dispositionType: "NOT_RESTOCKED" as const, locationId: null }];
    const req = await request("cm.return.dispose", { id: plan.id, expectedVersion, dispositions });
    return withTx(w.db, tx => disposeReturn(tx, w.shop.orgId, plan.id, expectedVersion, dispositions, req.id));
  }

  test("empty input packs exactly the shipment's lines and a foreign shipment cannot be substituted", async () => {
    const { first, second, plan, read } = await opened(2, true);
    const before = (await w.events(topic)).length;
    await assert.rejects(write({ ...plan, items: [first, second] }),
      { code: "NOT_FOUND", field: ["reverseDeliveryLineItems", "1", "reverseFulfillmentOrderLineItemId"] });
    assert.deepEqual(await read(), []);
    assert.equal((await w.events(topic)).length, before);
    const created = await write(plan);
    assert.deepEqual(created.delivery.lines.map(({ returnLineItemId, quantity }) => ({ returnLineItemId, quantity })), [first]);
    const next = { ...plan, expectedVersion: created.return.version, reverseFulfillmentOrderId: second.returnLineItemId };
    await assert.rejects(write({ ...next, deliveryId: created.delivery.id }), { code: "NOT_FOUND" });
    const last = await write(next);
    assert.deepEqual(await read(), [created.delivery, last.delivery]);
    assert.deepEqual(last.deliveries, await read());
    const other = await seedShop(w.db);
    assert.deepEqual(await deliveriesOf(w.db, other.orgId, plan.id), []);
    assert.equal((await w.events(topic)).length, before + 2);
  });

  test("label and tracking edits preserve the package and earlier events, with no notification on a no-op", async () => {
    const { plan, read } = await opened(2);
    const { delivery, return: ret } = await write(plan);
    assert.equal(delivery.lines.length, 2);
    assert.equal(delivery.tracking?.carrierName, "UPS");
    assert.equal(delivery.tracking?.url, "https://www.ups.com/track?loc=en_US&tracknum=1Z999AA10123456784");
    const edit = { ...plan, deliveryId: delivery.id, expectedVersion: ret.version, notifyCustomer: true };
    const before = await w.events(topic);
    await assert.rejects(write(edit), { code: "INVALID" });
    await assert.rejects(write({ ...edit, expectedVersion: plan.expectedVersion }), { status: 409 });
    assert.deepEqual(await w.events(topic), before);
    const changed = await write({ ...edit, tracking: { number: "LOCAL-A", url: null }, labelUrl: null });
    assert.deepEqual(changed.delivery.tracking, { number: "LOCAL-A", url: null, carrierName: null });
    assert.deepEqual(changed.delivery.label, delivery.label);
    const labelUrl = "https://returns.example.test/label2";
    const relabeled = await write({ ...edit, expectedVersion: changed.return.version, labelUrl, tracking: null });
    assert.equal(relabeled.delivery.version, 3);
    assert.equal(relabeled.delivery.label?.fileUrl, labelUrl);
    assert.deepEqual(relabeled.delivery.lines, delivery.lines);
    assert.deepEqual(relabeled.delivery.tracking, changed.delivery.tracking);
    assert.deepEqual(await read(), [relabeled.delivery]);
    assert.deepEqual((await w.events(topic)).slice(0, before.length), before);
  });

  test("split quantities, dispositions and stale approvals reserve only remaining units", async () => {
    const { plan, first, read } = await opened(4);
    const dispositions = [{ ...first, quantity: 1, dispositionType: "MISSING" as const, locationId: null }];
    const req = await request("cm.return.dispose", { ...plan, dispositions });
    const processed = await withTx(w.db, tx => disposeReturn(tx, w.shop.orgId, plan.id, plan.expectedVersion, dispositions, req.id));
    await assert.rejects(write(plan), { status: 409 });
    const open = { ...plan, expectedVersion: processed.return.version };
    await assert.rejects(write(open), { code: "INVALID" });
    const firstPackage = await write({ ...open, items: [{ ...first, quantity: 1 }] });
    const left = { ...plan, expectedVersion: firstPackage.return.version };
    await assert.rejects(write({ ...left, items: [{ ...first, quantity: 3 }] }), { code: "INVALID", field: ["reverseDeliveryLineItems", "0", "quantity"] });
    const secondPackage = await write({ ...left, items: [{ ...first, quantity: 2 }] });
    assert.deepEqual((await read()).map(d => d.lines[0].quantity), [1, 2]);
    assert.deepEqual(secondPackage.dispositions, processed.dispositions);
  });

  test("processing the first parcel releases its reservation exactly once, leaving two units for the next parcel", async () => {
    const { plan, first, read } = await opened(3, true);
    const one = { ...first, quantity: 1 };
    const initial = await write({ ...plan, items: [one] });
    const firstReceipt = await dispose(plan, one, initial.return.version);
    const next = { ...plan, expectedVersion: firstReceipt.return.version };
    await assert.rejects(write({ ...next, deliveryId: initial.delivery.id, labelUrl: "https://returns.example.test/late" }),
      { code: "INVALID_STATE", field: ["reverseDeliveryId"] });
    await assert.rejects(write({ ...next, items: [first] }), { code: "INVALID", field: ["reverseDeliveryLineItems", "0", "quantity"] });
    const rest = { ...first, quantity: 2 };
    const second = await write({ ...next, items: [rest] });
    assert.deepEqual((await read()).map(d => d.lines[0].quantity), [1, 2]);
    assert.equal(second.dispositions[0].deliveryLineId, initial.delivery.lines[0].id);
    const complete = await dispose(plan, rest, second.return.version);
    await assert.rejects(write({ ...plan, expectedVersion: complete.return.version, items: [one] }),
      { code: "INVALID_STATE", field: ["reverseFulfillmentOrderId"] });
  });

  test("inspection splits over earlier packages in order and never attaches an older disposition to a new package", async () => {
    const { plan, first } = await opened(5, true);
    const one = { ...first, quantity: 1 };
    const two = { ...first, quantity: 2 };
    const unbound = await dispose(plan, one, plan.expectedVersion);
    const a = await write({ ...plan, expectedVersion: unbound.return.version, items: [two] });
    const b = await write({ ...plan, expectedVersion: a.return.version, items: [two] });
    const result = await dispose(plan, { ...first, quantity: 3 }, b.return.version);
    assert.deepEqual(result.dispositions.map(d => [d.deliveryLineId, d.quantity]), [
      [null, 1], [a.delivery.lines[0].id, 2], [b.delivery.lines[0].id, 1],
    ]);
    assert.equal(new Set(result.dispositions.map(d => d.id)).size, 3);
    const next = { ...plan, expectedVersion: result.return.version, labelUrl: "https://returns.example.test/replacement" };
    await assert.rejects(write({ ...next, deliveryId: a.delivery.id }), { code: "INVALID_STATE" });
    await assert.rejects(write({ ...next, items: [one] }), { code: "INVALID" });
    const relabeled = await write({ ...next, deliveryId: b.delivery.id });
    assert.equal(relabeled.delivery.label?.fileUrl, next.labelUrl);
  });

  test("a refund and another return's package together consume the shared order line capacity", async () => {
    const { orgId, A } = w.shop;
    const order = await w.place([{ variant: A, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const [{ fulfillmentId, orderLineId }] = await shippedReturnLines(w.db, orgId, order.id);
    const ask = async (): Promise<DeliveryPlan> => {
      const { return: ret } = await withTx(w.db, tx => createOpenReturn(tx, orgId, {
        orderId: order.id, requestedAt: null, note: null,
        lines: [{ orderLineId, fulfillmentId, quantity: 1, reason: "unwanted", customerNote: null }],
      }, "Owner"));
      return {
        id: ret.id, expectedVersion: ret.version, reverseFulfillmentOrderId: ret.returnLineItems[0].id, deliveryId: null,
        items: [], tracking: { number: "RETURN", url: null }, labelUrl: null, notifyCustomer: false,
      };
    };
    const first = await ask();
    const second = await ask();
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
    }, 201);
    const before = (await w.events(topic)).length;
    await write(first);
    await assert.rejects(write(second), { code: "INVALID", field: ["reverseDeliveryLineItems"] });
    await assert.rejects(dispose(second, { returnLineItemId: second.reverseFulfillmentOrderId, quantity: 1 }, second.expectedVersion),
      { code: "INVALID", field: ["dispositionInputs", "0", "quantity"] });
    assert.deepEqual(await deliveriesOf(w.db, orgId, second.id), []);
    const duplicate = await w.admin("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
    });
    assert.equal(duplicate.status, 409);
    assert.match(JSON.stringify(duplicate.json), /only 0 fulfilled/);
    assert.equal((await w.events(topic)).length, before + 1);
  });

  for (const fullyShipped of [false, true]) {
    test(`a native receipt preserves the last packaged unit on a ${fullyShipped ? "fully" : "partially"} shipped order`, async () => {
      const { orgId, A } = w.shop;
      const order = await w.place([{ variant: A, quantity: 2 }]);
      const [row] = (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [orgId, order.id])).rows;
      await w.ok("POST", `/orders/${order.id}/fulfillments`, { lines: [{ orderLineId: row.id, quantity: fullyShipped ? 2 : 1 }] }, 201);
      const [{ fulfillmentId, orderLineId }] = await shippedReturnLines(w.db, orgId, order.id);
      const ask = async (shipment: string | null) => {
        const { return: ret } = await withTx(w.db, tx => createOpenReturn(tx, orgId, {
          orderId: order.id, requestedAt: null, note: null,
          lines: [{ orderLineId, ...(shipment ? { fulfillmentId: shipment } : {}), quantity: 1, reason: "unwanted", customerNote: null }],
        }, "Owner"));
        return { id: ret.id, expectedVersion: ret.version, reverseFulfillmentOrderId: ret.returnLineItems[0].id };
      };
      const shipped = await ask(fulfillmentId);
      const native = await ask(null);
      if (fullyShipped) await w.ok("POST", `/orders/${order.number}/refunds`, {
        refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
      }, 201);
      const plan: DeliveryPlan = { ...shipped, deliveryId: null, items: [], tracking: { number: "RETURN", url: null }, labelUrl: null, notifyCustomer: false };
      const box = await write(plan);
      const receive = () => withTx(w.db, tx => receiveReturn(tx, orgId, native.id, native.expectedVersion,
        [{ returnLineItemId: native.reverseFulfillmentOrderId, quantity: 1 }], false));
      if (fullyShipped) {
        // This unit already returned through the refund. The physical arrival
        // is still recorded, but cannot take the other parcel's stock.
        const arrived = await receive();
        assert.equal(arrived.return.returnLineItems[0].processedQuantity, 1);
        const duplicate = await w.admin("POST", `/returns/${native.id}/restock`, {
          expectedVersion: arrived.return.version, returnLineItems: [{ returnLineItemId: native.reverseFulfillmentOrderId, quantity: 1 }],
        });
        assert.equal(duplicate.status, 409);
      } else {
        await receive();
        const blocked = await w.admin("POST", `/orders/${order.number}/refunds`, {
          refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "CANCEL" }],
        });
        assert.equal(blocked.status, 409);
      }
      const seen = await dispose(plan, { returnLineItemId: plan.reverseFulfillmentOrderId, quantity: 1 }, box.return.version);
      assert.equal(seen.dispositions[0].deliveryLineId, box.delivery.lines[0].id);
    });
  }

  for (const selected of [0, 1]) {
    test(`either native receipt can take the one shipped restock slot, receipt ${selected + 1} first`, async () => {
      const { orgId, A } = w.shop;
      const order = await w.place([{ variant: A, quantity: 3 }]);
      const [row] = (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [orgId, order.id])).rows;
      await w.ok("POST", `/orders/${order.id}/fulfillments`, { lines: [{ orderLineId: row.id, quantity: 2 }] }, 201);
      const [{ orderLineId, fulfillmentId }] = await shippedReturnLines(w.db, orgId, order.id);
      const unit = { orderLineId, quantity: 1, reason: "unwanted" as const, customerNote: null };
      const open = (shipment?: string) => withTx(w.db, tx => createOpenReturn(tx, orgId, {
        orderId: order.id, requestedAt: null, note: null, lines: [{ ...unit, ...(shipment ? { fulfillmentId: shipment } : {}) }],
      }, "Owner"));
      const { return: linked } = await open(fulfillmentId);
      const plan: DeliveryPlan = {
        id: linked.id, expectedVersion: linked.version, reverseFulfillmentOrderId: linked.returnLineItems[0].id,
        deliveryId: null, items: [], tracking: { number: "BOX", url: null }, labelUrl: null, notifyCustomer: false,
      };
      const box = await write(plan);
      const receive = async () => {
        const { return: native } = await open();
        const returnLineItems = [{ returnLineItemId: native.returnLineItems[0].id, quantity: 1 }];
        const { return: received } = await w.ok("POST", `/returns/${native.id}/receive`, { expectedVersion: native.version, returnLineItems });
        return () => w.admin("POST", `/returns/${native.id}/restock`, { expectedVersion: received.version, returnLineItems });
      };
      const restock = [await receive(), await receive()];
      assert.equal((await restock[selected]()).status, 200);
      assert.equal((await restock[1 - selected]()).status, 409);
      const seen = await dispose(plan, { returnLineItemId: plan.reverseFulfillmentOrderId, quantity: 1 }, box.return.version);
      assert.equal(seen.dispositions[0].deliveryLineId, box.delivery.lines[0].id);
    });
  }

  test("receipts before a parcel stay unbound, later receipts stop labels without releasing the inspection reservation", async () => {
    const { plan, first } = await opened(3, true);
    const one = { ...first, quantity: 1 };
    const receive = (version: number) => withTx(w.db, tx => receiveReturn(tx, w.shop.orgId, plan.id, version, [one], false));
    const early = await receive(plan.expectedVersion);
    const firstBox = await write({ ...plan, items: [one], expectedVersion: early.return.version });
    const secondBox = await write({ ...plan, items: [one], expectedVersion: firstBox.return.version });
    const received = await receive(secondBox.return.version);
    const update = { ...plan, expectedVersion: received.return.version, labelUrl: "https://returns.example.test/changed" };
    await assert.rejects(write({ ...update, deliveryId: firstBox.delivery.id }), { code: "INVALID_STATE" });
    await assert.rejects(write({ ...update, items: [one] }), { code: "INVALID" });
    const changed = await write({ ...update, deliveryId: secondBox.delivery.id });
    const inspected = await dispose(plan, { ...first, quantity: 2 }, changed.return.version);
    assert.deepEqual(inspected.dispositions.map(row => [row.deliveryLineId, row.quantity]), [[null, 1], [firstBox.delivery.lines[0].id, 1]]);
  });

  for (const refundFirst of [false, true]) {
    test(`a direct refund ${refundFirst ? "before" : "after"} packing cannot consume a received unit or its next parcel`, async () => {
      const { plan, first, order } = await opened(2, true);
      const unit = { ...first, quantity: 1 };
      const [{ orderLineId }] = (await shippedReturnLines(w.db, w.shop.orgId, order.id)).filter(row => row.quantity === 2);
      const refund = () => w.admin("POST", `/orders/${order.number}/refunds`, {
        refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "RETURN" }],
      });
      const received = await withTx(w.db, tx => receiveReturn(tx, w.shop.orgId, plan.id, plan.expectedVersion, [unit], false));
      const next = { ...plan, expectedVersion: received.return.version, items: [unit] };
      if (refundFirst) {
        assert.equal((await refund()).status, 201);
        await assert.rejects(write(next), { code: "INVALID" });
        const result = await dispose(plan, unit, received.return.version);
        assert.equal(result.dispositions[0].deliveryLineId, null);
      } else {
        const box = await write(next);
        assert.equal((await refund()).status, 409);
        const result = await dispose(plan, first, box.return.version);
        assert.deepEqual(result.dispositions.map(d => d.deliveryLineId), [null, box.delivery.lines[0].id]);
      }
    });
  }

  test("two competing parcels cannot reserve the same units", async () => {
    const { plan, read } = await opened(2);
    const before = (await w.events(topic)).length;
    const results = await Promise.allSettled([write(plan), write(plan)]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    const failed = results.find(r => r.status === "rejected");
    assert.equal(failed?.reason.status, 409);
    assert.equal((await read()).length, 1);
    assert.equal((await w.events(topic)).length, before + 1);
  });

  test("a revoked app grant fails at execution, and a later transaction failure rolls back the event and package", async () => {
    const { plan, read } = await opened(2);
    const orgId = w.shop.orgId;
    const before = (await w.events(topic)).length;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const installer = { display: "Owner", keyId: owner.id };
    const app = await withTx(w.db, async tx => {
      const registration = await createApp(tx, orgId, { title: "Returns", kind: "custom", scopes: ["write_returns"] }, "tests");
      const { installation } = await installApp(tx, orgId, registration.id, ["write_returns"], installer, { merge: false });
      return { appId: registration.id, installationId: installation.id, title: registration.title, clientId: registration.clientId };
    });
    const req = await request("cm.return.delivery_create", plan);
    await withTx(w.db, tx => installApp(tx, orgId, app.appId, ["read_returns"], installer, { merge: false }));
    await assert.rejects(withTx(w.db, tx => writeDelivery(tx, orgId, plan, req.id, app)), { status: 403 });
    await assert.rejects(withTx(w.db, async tx => {
      await writeDelivery(tx, orgId, plan, req.id);
      throw new Error("late failure");
    }), /late failure/);
    assert.deepEqual(await read(), []);
    assert.equal((await w.events(topic)).length, before);
    assert.equal((await loadReturn(w.db, orgId, plan.id)).version, plan.expectedVersion);
    const retried = await withTx(w.db, tx => writeDelivery(tx, orgId, plan, req.id));
    assert.deepEqual(await read(), [retried.delivery]);
  });
});
