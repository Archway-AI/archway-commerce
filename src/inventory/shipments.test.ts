// Inventory shipments (db/0896) on a real Postgres, through the real admin routes: one transfer carried by several shipments, each with its own tracking,
// shipped and received on its own. Received units land as accepted (on hand), rejected (written off), damaged or quality control (the level's unavailable
// buckets), and every unit received leaves the destination's incoming. receiveTransfer and receivePurchaseOrder take the same damaged and quality control counts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES, ruleFor } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import { topicNeeds } from "../apps/scopes.ts";

type Json = Record<string, any>;
const ACTION_LEVELS = {
  "cm.inventory_shipment.create_in_transit": 2, "cm.inventory_shipment.update": 2, "cm.inventory_shipment.delete": 1,
  "cm.inventory_shipment.create": 2, "cm.inventory_shipment.ship": 2, "cm.inventory_shipment.receive": 2,
} as const;

describe("inventory shipments", () => {
  let w: World;
  let restoreLog: () => void;
  let annex: string;
  let seq = 0;

  /** A product of its own, so each test's stock is its own. */
  const item = async (stock: number) => {
    const p = await w.product(`Shipped ${++seq}`, `shipped-${seq}`, { priceMinor: 1000, stock });
    return p.variants[0].id;
  };
  /** A level, all zeros where nothing has ever been stocked. */
  const level = async (variantId: string, at: string) => (await w.level(variantId, at)) ?? { onHand: 0, incoming: 0, damaged: 0, qualityControl: 0 };
  const home = (v: string) => level(v, w.shop.locationId);
  const away = (v: string) => level(v, annex);
  const transferOf = async (v: string, quantity: number) => {
    const made = await w.api("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: annex, lineItems: [{ inventoryItemId: v, quantity }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body.inventoryTransfer as Json;
  };
  const shipmentOf = async (transferId: string, lines: Json[], over: Json = {}) => {
    const res = await w.api("POST", `/inventory/transfers/${transferId}/shipments`, { lines, ...over });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.inventoryShipment as Json;
  };
  const ship = async (id: string) => {
    const res = await w.api("POST", `/inventory/shipments/${id}/ship`, {});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.inventoryShipment as Json;
  };
  const receive = (id: string, lines?: Json[]) => w.api("POST", `/inventory/shipments/${id}/receive`, lines ? { lines } : {});
  const transfer = async (id: string) => (await w.api("GET", `/inventory/transfers/${id}`)).body.inventoryTransfer as Json;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("shipments");
    annex = await w.secondLocation();
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("immediate dispatch requires both creation and shipping approvals", () => {
    const rules = {
      ...DEFAULT_RULES, "cm.inventory_shipment.create": { level: 1 as const },
      "cm.inventory_shipment.ship": { level: 2 as const, twoPeople: true },
    };
    assert.deepEqual(ruleFor(rules, "cm.inventory_shipment.create_in_transit", {}), { level: 1, twoPeople: true });
  });

  test("the shipment actions have explicit policies, move no money, have executors, and their topics are in the catalogue", () => {
    const executors = buildExecutors({});
    for (const [name, level] of Object.entries(ACTION_LEVELS) as [keyof typeof ACTIONS, number][]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(DEFAULT_RULES[name].level, level, name);
      assert.equal(typeof executors[name], "function", name);
    }
    for (const topic of ["inventory_shipments/create", "inventory_shipments/update", "inventory_shipments/receive", "inventory_shipments/delete"]) assert.ok(topic in EVENT_CATALOGUE, topic);
  });

  describe("a transfer carried by two shipments", () => {
    let v: string;
    let t: Json;
    let a: Json;
    let b: Json;
    before(async () => { v = await item(20); t = await transferOf(v, 10); });

    test("shipments are drafts with their own tracking and move no stock; more than the transfer holds is refused", async () => {
      const [o0, d0] = [(await home(v)).onHand, (await away(v)).onHand];
      a = await shipmentOf(t.id, [{ inventoryItemId: v, quantity: 6 }], { trackingNumber: "1Z-A", trackingCompany: "UPS", trackingUrl: "https://track.example/1Z-A", estimatedArrivalAt: "2027-03-01T00:00:00Z" });
      assert.deepEqual([a.status, a.trackingNumber, a.trackingCompany, a.transferId, a.lines[0].quantity], ["DRAFT", "1Z-A", "UPS", t.id, 6]);
      const over = await w.api("POST", `/inventory/transfers/${t.id}/shipments`, { lines: [{ inventoryItemId: v, quantity: 5 }] });
      assert.deepEqual([over.status, over.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_HIGH"], "6 of 10 are taken, so 5 is one too many");
      b = await shipmentOf(t.id, [{ inventoryItemId: v, quantity: 4 }], { trackingNumber: "9400-B", trackingCompany: "USPS" });
      const full = await w.api("POST", `/inventory/transfers/${t.id}/shipments`, { lines: [{ inventoryItemId: v, quantity: 1 }] });
      assert.equal(full.status, 409);
      const other = await item(1);
      const stranger = await w.api("POST", `/inventory/transfers/${t.id}/shipments`, { lines: [{ inventoryItemId: other, quantity: 1 }] });
      assert.equal(stranger.status, 404, "an item the transfer does not carry");
      assert.equal((await w.api("POST", `/inventory/transfers/${t.id}/shipments`, { lines: [] })).status, 400);
      assert.deepEqual([(await home(v)).onHand, (await away(v)).onHand, (await away(v)).incoming], [o0, d0, 0]);
      const listed = await w.api("GET", `/inventory/transfers/${t.id}/shipments`);
      assert.deepEqual(listed.body.inventoryShipments.map((s: Json) => s.id), [a.id, b.id]);
    });

    test("shipping one takes its quantity off the origin and makes it the destination's incoming; the transfer goes in transit", async () => {
      const [o0, d0] = [(await home(v)).onHand, (await away(v)).onHand];
      const shipped = await ship(a.id);
      assert.deepEqual([shipped.status, typeof shipped.shippedAt], ["IN_TRANSIT", "string"]);
      assert.deepEqual([(await home(v)).onHand, (await away(v)).onHand, (await away(v)).incoming], [o0 - 6, d0, 6]);
      const tr = await transfer(t.id);
      assert.deepEqual([tr.status, tr.lineItems[0].shippedQuantity], ["IN_TRANSIT", 6]);
      assert.equal((await w.api("POST", `/inventory/shipments/${a.id}/ship`, {})).status, 409, "a shipment ships once");
      const direct = await w.api("POST", `/inventory/transfers/${t.id}/ship`, {});
      assert.equal(direct.status, 409, "a transfer that has shipments is shipped by them");
      await ship(b.id);
      assert.deepEqual([(await home(v)).onHand, (await away(v)).incoming], [o0 - 10, 10]);
      assert.equal((await transfer(t.id)).lineItems[0].shippedQuantity, 10);
    });

    test("a partial receipt leaves the shipment and the transfer partly received; receiving the rest finishes that shipment only", async () => {
      const d0 = (await away(v)).onHand;
      const first = await receive(a.id, [{ shipmentLineId: a.lines[0].id, accepted: 3 }]);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      assert.deepEqual([first.body.inventoryShipment.status, first.body.inventoryShipment.lines[0].acceptedQuantity], ["PARTIALLY_RECEIVED", 3]);
      assert.deepEqual([(await away(v)).onHand, (await away(v)).incoming], [d0 + 3, 7]);
      assert.equal((await transfer(t.id)).status, "IN_PROGRESS");
      const over = await receive(a.id, [{ shipmentLineId: a.lines[0].id, accepted: 4 }]);
      assert.deepEqual([over.status, over.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_HIGH"], "3 are left of 6");
      const rest = await receive(a.id);
      assert.equal(rest.status, 200, JSON.stringify(rest.body));
      assert.deepEqual([rest.body.inventoryShipment.status, rest.body.inventoryShipment.lines[0].acceptedQuantity, typeof rest.body.inventoryShipment.receivedAt], ["RECEIVED", 6, "string"]);
      assert.deepEqual([(await away(v)).onHand, (await away(v)).incoming], [d0 + 6, 4]);
      assert.equal((await transfer(t.id)).status, "IN_PROGRESS", "the second shipment is still on its way");
      assert.equal((await receive(a.id)).status, 409, "a received shipment cannot be received again");
    });

    test("receiving the last shipment completes the transfer", async () => {
      const d0 = (await away(v)).onHand;
      const done = await receive(b.id);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.deepEqual([(await away(v)).onHand, (await away(v)).incoming], [d0 + 4, 0]);
      const tr = await transfer(t.id);
      assert.deepEqual([tr.status, tr.lineItems[0].receivedQuantity, typeof tr.completedAt], ["TRANSFERRED", 10, "string"]);
      for (const topic of ["inventory_shipments/create", "inventory_shipments/update", "inventory_shipments/receive"]) assert.ok((await w.outbox(topic)).length >= 2, topic);
    });
  });

  test("received units land in the exact on hand, damaged and quality control quantities, and every one leaves incoming", async () => {
    const v = await item(20);
    const t = await transferOf(v, 12);
    const s = await shipmentOf(t.id, [{ inventoryItemId: v, quantity: 12 }]);
    await ship(s.id);
    const before = await away(v);
    assert.deepEqual([before.onHand, before.incoming, before.damaged, before.qualityControl], [0, 12, 0, 0]);
    const res = await receive(s.id, [{ shipmentLineId: s.lines[0].id, accepted: 4, rejected: 1, damaged: 2, qualityControl: 3 }]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const l = res.body.inventoryShipment.lines[0];
    assert.deepEqual([l.acceptedQuantity, l.rejectedQuantity, l.damagedQuantity, l.qualityControlQuantity], [4, 1, 2, 3]);
    const after = await away(v);
    assert.deepEqual([after.onHand, after.incoming, after.damaged, after.qualityControl], [4, 2, 2, 3]);
    assert.equal(res.body.inventoryShipment.status, "PARTIALLY_RECEIVED");
    const rest = await receive(s.id, [{ shipmentLineId: s.lines[0].id, damaged: 2 }]);
    assert.equal(rest.status, 200, JSON.stringify(rest.body));
    const end = await away(v);
    assert.deepEqual([end.onHand, end.incoming, end.damaged, end.qualityControl], [4, 0, 4, 3]);
    assert.equal(rest.body.inventoryShipment.status, "RECEIVED");
    assert.equal((await transfer(t.id)).status, "TRANSFERRED", "a rejected unit is still accounted for");
    const ledger = (await w.t.pool.query(
      "select reason, unavailable_name, unavailable_delta, on_hand_delta, incoming_delta from base.cm__inventory_adjustments where org_id = $1 and variant_id = $2 and location_id = $3 and ref_type like 'shipment_receipt%' order by reason, on_hand_delta desc",
      [w.shop.orgId, v, annex])).rows;
    assert.deepEqual(ledger.map((r) => [r.reason, r.unavailable_name, r.unavailable_delta, r.on_hand_delta, r.incoming_delta]), [
      ["damaged", "damaged", 2, 0, -2], ["damaged", "damaged", 2, 0, -2], ["movement_received", null, null, 4, -4], ["movement_received", null, null, 0, -1],
      ["quality_control", "quality_control", 3, 0, -3],
    ]);
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });

  test("receiving more than is outstanding in total, or nothing, is refused and changes nothing", async () => {
    const v = await item(10);
    const t = await transferOf(v, 5);
    const s = await shipmentOf(t.id, [{ inventoryItemId: v, quantity: 5 }]);
    assert.equal((await receive(s.id)).status, 409, "a draft cannot be received");
    await ship(s.id);
    const over = await receive(s.id, [{ shipmentLineId: s.lines[0].id, accepted: 2, damaged: 2, qualityControl: 2 }]);
    assert.deepEqual([over.status, over.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_HIGH"]);
    assert.equal((await receive(s.id, [{ shipmentLineId: s.lines[0].id }])).status, 400);
    assert.equal((await receive(s.id, [{ shipmentLineId: "00000000-0000-4000-8000-000000000009", accepted: 1 }])).status, 404);
    assert.deepEqual([(await away(v)).onHand, (await away(v)).incoming, (await away(v)).damaged], [0, 5, 0]);
  });

  test("canceling a transfer cancels its open shipments; a transfer with shipments is not received as a whole", async () => {
    const v = await item(10);
    const t = await transferOf(v, 6);
    const s = await shipmentOf(t.id, [{ inventoryItemId: v, quantity: 4 }]);
    await ship(s.id);
    assert.equal((await w.api("POST", `/inventory/transfers/${t.id}/receive`, {})).status, 409);
    const canceled = await w.api("POST", `/inventory/transfers/${t.id}/cancel`, {});
    assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
    assert.deepEqual([(await home(v)).onHand, (await away(v)).incoming], [10, 0], "what was on its way came back");
    assert.equal((await w.api("GET", `/inventory/transfers/${t.id}/shipments`)).body.inventoryShipments[0].status, "CANCELED");
    assert.equal((await w.api("POST", `/inventory/transfers/${t.id}/shipments`, { lines: [{ inventoryItemId: v, quantity: 1 }] })).status, 409);
  });

  test("a transfer shipped as a whole has nothing left to put on a shipment: its stock leaves the origin once", async () => {
    const v = await item(10);
    const t = await transferOf(v, 6);
    assert.equal((await w.api("POST", `/inventory/transfers/${t.id}/ship`, {})).status, 200);
    assert.deepEqual([(await home(v)).onHand, (await away(v)).incoming], [4, 6]);
    const more = await w.api("POST", `/inventory/transfers/${t.id}/shipments`, { lines: [{ inventoryItemId: v, quantity: 1 }] });
    assert.deepEqual([more.status, more.body.userErrors?.[0]?.code], [409, "INVALID_QUANTITY_TOO_HIGH"], "all 6 have shipped already");
    assert.deepEqual([(await home(v)).onHand, (await away(v)).incoming], [4, 6]);
    assert.equal((await transfer(t.id)).lineItems[0].shippedQuantity, 6);
  });

  test("receiveTransfer takes damaged and qualityControl beside accepted and rejected, and they count against what is outstanding", async () => {
    const v = await item(10);
    const t = await transferOf(v, 6);
    assert.equal((await w.api("POST", `/inventory/transfers/${t.id}/ship`, {})).status, 200);
    const line = t.lineItems[0].id;
    const res = await w.api("POST", `/inventory/transfers/${t.id}/receive`, { lineItems: [{ transferLineItemId: line, quantity: 2, damaged: 1, qualityControl: 1 }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const l = await away(v);
    assert.deepEqual([l.onHand, l.incoming, l.damaged, l.qualityControl], [2, 2, 1, 1]);
    assert.equal(res.body.inventoryTransfer.status, "IN_PROGRESS");
    const over = await w.api("POST", `/inventory/transfers/${t.id}/receive`, { lineItems: [{ transferLineItemId: line, quantity: 1, damaged: 2 }] });
    assert.deepEqual([over.status, over.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_HIGH"]);
    const onlyDamaged = await w.api("POST", `/inventory/transfers/${t.id}/receive`, { lineItems: [{ transferLineItemId: line, damaged: 2 }] });
    assert.equal(onlyDamaged.status, 200, JSON.stringify(onlyDamaged.body));
    assert.deepEqual([onlyDamaged.body.inventoryTransfer.status, (await away(v)).damaged, (await away(v)).incoming], ["TRANSFERRED", 3, 0]);
    assert.equal((await w.api("POST", `/inventory/transfers/${t.id}/receive`, { lineItems: [{ transferLineItemId: line, damaged: -1, quantity: 1 }] })).status, 400);
  });

  test("receivePurchaseOrder takes damaged and qualityControl too", async () => {
    const v = await item(0);
    const made = await w.api("POST", "/purchase-orders", {
      supplier: { name: "Acme Supply" }, destinationLocationId: annex, currencyCode: "CAD", lineItems: [{ inventoryItemId: v, quantity: 9, unitCost: { amount: "2.00" } }],
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const po = made.body.purchaseOrder;
    assert.equal((await w.api("POST", `/purchase-orders/${po.id}/order`, {})).status, 200);
    const line = po.lineItems[0].id;
    const res = await w.api("POST", `/purchase-orders/${po.id}/receive`, { lineItems: [{ purchaseOrderLineItemId: line, quantity: 4, damaged: 2, qualityControl: 1 }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const l = await away(v);
    assert.deepEqual([l.onHand, l.incoming, l.damaged, l.qualityControl], [4, 2, 2, 1]);
    assert.equal(res.body.purchaseOrder.status, "PARTIALLY_RECEIVED");
    const over = await w.api("POST", `/purchase-orders/${po.id}/receive`, { lineItems: [{ purchaseOrderLineItemId: line, quantity: 1, qualityControl: 2 }] });
    assert.deepEqual([over.status, over.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_HIGH"]);
    const rest = await w.api("POST", `/purchase-orders/${po.id}/receive`, { lineItems: [{ purchaseOrderLineItemId: line, damaged: 2 }] });
    assert.equal(rest.status, 200, JSON.stringify(rest.body));
    assert.deepEqual([rest.body.purchaseOrder.status, (await away(v)).incoming, (await away(v)).damaged], ["RECEIVED", 0, 4]);
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });
});

describe("inventory shipment webhooks", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("shipwhk", { events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false } }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  test("an app with read_inventory_shipments subscribes to inventory_shipments/create; one without it is refused", async () => {
    for (const topic of ["inventory_shipments/create", "inventory_shipments/update", "inventory_shipments/receive", "inventory_shipments/delete"]) {
      assert.deepEqual(topicNeeds(topic), ["read_inventory_shipments", "read_inventory_shipments_received_items"], topic);
    }
    const rest = async (token: string, topic: string) => {
      const res = await s.app.request("/admin/api/2026-10/webhooks.json", {
        method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json" },
        body: JSON.stringify({ webhook: { topic, address: "https://hooks.example.com/app/shipments", format: "json" } }),
      });
      return { status: res.status, json: await res.json() };
    };
    const install = async (scopes: string[]) => {
      const app = await s.ok("POST", "/apps", { title: `App ${scopes.join("+")}`, kind: "custom", scopes }, 201);
      return (await s.ok("POST", `/apps/${app.app.id}/install`, {})).accessToken as string;
    };
    const allowed = await rest(await install(["read_inventory_shipments"]), "inventory_shipments/create");
    assert.equal(allowed.status, 201, JSON.stringify(allowed.json));
    const denied = await rest(await install(["read_inventory"]), "inventory_shipments/create");
    assert.ok(denied.status >= 400 && denied.status < 500, `${denied.status} ${JSON.stringify(denied.json)}`);
  });
});
