// Purchase orders on a real Postgres, through the real admin routes: an order to a supplier for one location, ordered (the stock is incoming), received in
// parts (incoming becomes on hand, rejected units are written off), closed (what is still incoming is released), and the cost of what was received
// feeding the item's cost. Every stock change is one ledger row with the actor; the invariants say so at the end.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { world, TOKEN } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { EVENT_CATALOGUE, TOPICS } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";

type Json = Record<string, any>;
const ACTION_LEVELS = {
  "cm.purchase_order.create": 2, "cm.purchase_order.update": 2, "cm.purchase_order.order": 2, "cm.purchase_order.receive": 2, "cm.purchase_order.close": 2, "cm.purchase_order.delete": 1,
} as const;

describe("purchase orders", () => {
  let w: World;
  let restoreLog: () => void;
  let admin: Hono;
  let annex: string;
  let hat: Awaited<ReturnType<World["product"]>>;
  let seq = 0;

  const call = async (orgId: string, token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await admin.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Json };
  };
  const api = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => call(w.shop.orgId, TOKEN, method, path, body, headers);
  const line = (inventoryItemId: string, quantity: number, amount = "10.00") => ({ inventoryItemId, quantity, unitCost: { amount } });
  const draft = (lineItems: Json[], over: Json = {}) => ({
    supplier: { name: "Acme Supply", email: "orders@acme.example", phone: "+1 555 0100" }, destinationLocationId: annex, currencyCode: "CAD", lineItems, ...over,
  });
  /** A purchase order made through the API, as the view the API answers with. */
  const make = async (lineItems: Json[], over: Json = {}) => {
    const res = await api("POST", "/purchase-orders", draft(lineItems, over));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.purchaseOrder as Json;
  };
  const ordered = async (lineItems: Json[], over: Json = {}) => {
    const po = await make(lineItems, over);
    const res = await api("POST", `/purchase-orders/${po.id}/order`, {});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.purchaseOrder as Json;
  };
  const receive = (id: string, lineItems?: Json[], headers: Record<string, string> = {}) => api("POST", `/purchase-orders/${id}/receive`, lineItems ? { lineItems } : {}, headers);
  const get = async (id: string) => (await api("GET", `/purchase-orders/${id}`)).body.purchaseOrder as Json;
  const lineOf = (po: Json, item: string) => po.lineItems.find((l: Json) => l.inventoryItemId === item);
  const level = (item: string, at: string = annex) => w.level(item, at);
  const cost = async (item: string) => {
    const row = (await w.t.pool.query("select cost_minor, version from base.cm__variants where org_id = $1 and id = $2", [w.shop.orgId, item])).rows[0];
    return { cost: row.cost_minor === null ? null : Number(row.cost_minor), version: row.version as number };
  };
  const count = async (table: string, orgId: string = w.shop.orgId) => (await w.t.pool.query(`select count(*)::int as n from base.${table} where org_id = $1`, [orgId])).rows[0].n as number;
  const ledger = async (ref: string, item: string) => (await w.t.pool.query(
    "select reason, ref_type, on_hand_delta, incoming_delta, actor, note from base.cm__inventory_adjustments where org_id = $1 and variant_id = $2 and ref_type = $3 order by created_at, id", [w.shop.orgId, item, ref])).rows;
  /** A product of its own (so a test's stock and cost are its own), with `stock` at the warehouse. */
  const item = async (stock: number) => {
    const p = await w.product(`Costed ${++seq}`, `costed-${seq}`, { priceMinor: 1000, stock });
    return p.variants[0].id;
  };

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("po");
    admin = new Hono();
    admin.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    admin.route("/", adminRoutes(w.t.db, {}));
    annex = await w.secondLocation();
    hat = await w.product("Hat", "hat", { priceMinor: 1500, stock: 20 });
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("every purchase order action is registered at its level, moves no money and has an executor", () => {
    const executors = buildExecutors({});
    for (const [name, level] of Object.entries(ACTION_LEVELS) as [keyof typeof ACTIONS, number][]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(DEFAULT_RULES[name].level, level, name);
      assert.equal(typeof executors[name], "function", name);
    }
  });

  describe("create", () => {
    test("a draft holds the supplier, the lines and their costs, and moves no stock", async () => {
      const v = hat.variants[0].id;
      const res = await api("POST", "/purchase-orders", draft([line(v, 10, "12.50")], {
        referenceNumber: "SUP-77", paymentTerms: "Net 30", expectedDate: "2027-01-15", note: "Spring order", tags: ["spring", "hats"],
      }));
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.deepEqual(res.body.userErrors, []);
      const po = res.body.purchaseOrder;
      assert.deepEqual([po.name, po.number, po.status, po.version], ["#PO1001", 1001, "DRAFT", 1]);
      assert.deepEqual(po.supplier, { name: "Acme Supply", email: "orders@acme.example", phone: "+1 555 0100" });
      assert.deepEqual([po.destinationLocationId, po.currencyCode, po.referenceNumber, po.paymentTerms, po.expectedDate, po.note, po.tags], [annex, "CAD", "SUP-77", "Net 30", "2027-01-15", "Spring order", ["spring", "hats"]]);
      assert.deepEqual([po.orderedAt, po.closedAt], [null, null]);
      assert.deepEqual(po.lineItems.map((l: Json) => [l.productTitle, l.sku, l.quantity, l.receivedQuantity, l.rejectedQuantity, l.unitCost]), [["Hat", null, 10, 0, 0, { amount: "12.5", currencyCode: "CAD" }]]);
      assert.deepEqual(po.totals, { quantity: 10, received: 0, cost: { amount: "125.0", currencyCode: "CAD" } });
      assert.equal((await level(v))?.incoming ?? 0, 0, "a draft puts nothing on its way");
      assert.equal((await api("GET", `/purchase-orders/${po.id}`)).body.purchaseOrder.name, "#PO1001");
      const second = await make([line(v, 1)]);
      assert.equal(second.name, "#PO1002", "numbers count up per shop");
    });

    test("a mistake is a 4xx with userErrors that name the field, and creates nothing", async () => {
      const v = hat.variants[0].id;
      const lost = (await w.api("POST", "/locations", { name: "Closed depot", address: { countryCode: "CA" } })).body.location.id as string;
      assert.equal((await w.api("POST", `/locations/${lost}/deactivate`, {})).status, 200);
      const bundleMade = await w.api("POST", "/bundles", { title: "Hat kit", priceMinor: 3000, components: [{ productId: hat.productId, quantity: 1 }] });
      assert.equal(bundleMade.status, 201, JSON.stringify(bundleMade.body));
      const bundleVariant = bundleMade.body.variants[0].id as string;
      const noTrack = await item(0);
      const v1 = (await w.t.pool.query("select version from base.cm__variants where id = $1", [noTrack])).rows[0].version;
      assert.equal((await w.api("PATCH", `/variants/${noTrack}`, { inventoryTracked: false, expectedVersion: v1 })).status, 200);
      const before = [await count("cm__purchase_orders"), await count("cm__purchase_order_lines"), await count("cm__outbox")];
      const cases: [string, Json, number, string, string[] | null][] = [
        ["an unknown item", draft([line("00000000-0000-4000-8000-000000000009", 1)]), 404, "INVENTORY_ITEM_NOT_FOUND", ["input", "lineItems", "0", "inventoryItemId"]],
        ["a bundle", draft([line(bundleVariant, 1)]), 409, "INVALID_INVENTORY_ITEM", ["input", "lineItems", "0", "inventoryItemId"]],
        ["an untracked item", draft([line(noTrack, 1)]), 409, "ITEM_NOT_STOCKED_AT_LOCATION", ["input", "lineItems", "0", "inventoryItemId"]],
        ["an inactive location", draft([line(v, 1)], { destinationLocationId: lost }), 409, "LOCATION_NOT_FOUND", ["input", "destinationLocationId"]],
        ["an unknown location", draft([line(v, 1)], { destinationLocationId: "00000000-0000-4000-8000-000000000003" }), 404, "LOCATION_NOT_FOUND", ["input", "destinationLocationId"]],
        ["no lines", draft([]), 400, "LINE_ITEMS_REQUIRED", ["input", "lineItems"]],
        ["a currency that does not exist", draft([line(v, 1)], { currencyCode: "XQZ" }), 400, "INVALID_CURRENCY", ["input", "currencyCode"]],
        ["a currency in lower case", draft([line(v, 1)], { currencyCode: "cad" }), 400, "INVALID_CURRENCY", ["input", "currencyCode"]],
        ["a date that is not a day", draft([line(v, 1)], { expectedDate: "2027-02-30" }), 400, "INVALID_DATE", ["input", "expectedDate"]],
        ["a date with a time", draft([line(v, 1)], { expectedDate: "2027-02-10T10:00:00Z" }), 400, "INVALID_DATE", ["input", "expectedDate"]],
        ["the same item twice", draft([line(v, 1), line(v, 2)]), 400, "DUPLICATE_INVENTORY_ITEM", ["input", "lineItems", "1", "inventoryItemId"]],
        ["a cost with more decimals than the currency has", draft([line(v, 1, "12.505")]), 400, "INVALID_AMOUNT", ["input", "lineItems", "0", "unitCost", "amount"]],
        ["a negative cost", draft([line(v, 1, "-1.00")]), 400, "INVALID_AMOUNT", ["input", "lineItems", "0", "unitCost", "amount"]],
        ["a cost with decimals in a currency that has none", draft([line(v, 1, "100.5")], { currencyCode: "JPY" }), 400, "INVALID_AMOUNT", ["input", "lineItems", "0", "unitCost", "amount"]],
        ["a quantity of zero", draft([line(v, 0)]), 400, "INVALID", null],
        ["no supplier name", draft([line(v, 1)], { supplier: { name: "  " } }), 400, "INVALID", null],
      ];
      for (const [what, body, status, code, field] of cases) {
        const res = await api("POST", "/purchase-orders", body);
        assert.equal(res.status, status, `${what}: ${JSON.stringify(res.body)}`);
        assert.equal(res.body.userErrors[0].code, code, what);
        if (field) assert.deepEqual(res.body.userErrors[0].field, field, what);
      }
      assert.deepEqual([await count("cm__purchase_orders"), await count("cm__purchase_order_lines"), await count("cm__outbox")], before, "nothing was written");
    });
  });

  describe("a draft", () => {
    test("is edited with the version it was read at, lines and all, and a stale version is a 409", async () => {
      const a = hat.variants[0].id;
      const b = await item(3);
      const po = await make([line(a, 4, "5.00")]);
      const res = await api("PATCH", `/purchase-orders/${po.id}`, {
        expectedVersion: po.version, supplier: { name: "Zed Wholesale" }, expectedDate: "2027-03-01", note: null, tags: ["rush"], lineItems: [line(a, 6, "5.25"), line(b, 2, "9.00")],
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const edited = res.body.purchaseOrder;
      assert.deepEqual([edited.version, edited.supplier, edited.expectedDate, edited.note, edited.tags], [2, { name: "Zed Wholesale", email: null, phone: null }, "2027-03-01", null, ["rush"]]);
      assert.deepEqual(edited.lineItems.map((l: Json) => [l.inventoryItemId, l.quantity, l.unitCost.amount]).sort(), [[a, 6, "5.25"], [b, 2, "9.0"]].sort());
      assert.equal(edited.totals.cost.amount, "49.5");
      const stale = await api("PATCH", `/purchase-orders/${po.id}`, { expectedVersion: po.version, note: "stale" });
      assert.equal(stale.status, 409);
      assert.equal((await get(po.id)).note, null);
      const noLines = await api("PATCH", `/purchase-orders/${po.id}`, { expectedVersion: 2, currencyCode: "USD" });
      assert.deepEqual([noLines.status, noLines.body.userErrors[0].code], [400, "LINE_ITEMS_REQUIRED"]);
      const usd = await api("PATCH", `/purchase-orders/${po.id}`, { expectedVersion: 2, currencyCode: "USD", lineItems: [line(a, 6, "4.00")] });
      assert.deepEqual([usd.status, usd.body.purchaseOrder.currencyCode, usd.body.purchaseOrder.lineItems[0].unitCost], [200, "USD", { amount: "4.0", currencyCode: "USD" }]);
      const bad = await api("PATCH", `/purchase-orders/${po.id}`, { expectedVersion: 3, lineItems: [line(a, 1), line(a, 2)] });
      assert.deepEqual([bad.status, bad.body.userErrors[0].code], [400, "DUPLICATE_INVENTORY_ITEM"]);
    });

    test("is deleted with its version, and only while it is a draft", async () => {
      const v = hat.variants[0].id;
      const po = await make([line(v, 2)]);
      assert.equal((await api("DELETE", `/purchase-orders/${po.id}`, { expectedVersion: 99 })).status, 409);
      const gone = await api("DELETE", `/purchase-orders/${po.id}`, { expectedVersion: po.version });
      assert.deepEqual([gone.status, gone.body.deletedPurchaseOrderId, gone.body.userErrors], [200, po.id, []]);
      assert.equal((await api("GET", `/purchase-orders/${po.id}`)).status, 404);
      assert.equal((await w.t.pool.query("select count(*)::int as n from base.cm__purchase_order_lines where purchase_order_id = $1", [po.id])).rows[0].n, 0);
      const live = await ordered([line(v, 2)]);
      const refused = await api("DELETE", `/purchase-orders/${live.id}`, { expectedVersion: live.version });
      assert.deepEqual([refused.status, refused.body.userErrors[0].code], [409, "INVALID_PURCHASE_ORDER_STATUS"]);
      const edit = await api("PATCH", `/purchase-orders/${live.id}`, { expectedVersion: live.version, note: "late" });
      assert.deepEqual([edit.status, edit.body.userErrors[0].code], [409, "INVALID_PURCHASE_ORDER_STATUS"]);
      assert.equal((await api("POST", `/purchase-orders/${live.id}/close`, {})).status, 200);
    });

    test("cannot be received or closed", async () => {
      const po = await make([line(hat.variants[0].id, 2)]);
      for (const verb of ["receive", "close"]) {
        const res = await api("POST", `/purchase-orders/${po.id}/${verb}`, {});
        assert.deepEqual([res.status, res.body.userErrors[0].code], [409, "INVALID_PURCHASE_ORDER_STATUS"], verb);
      }
      assert.equal((await get(po.id)).status, "DRAFT");
    });
  });

  describe("ordering, receiving and closing", () => {
    let a: string;
    let b: string;
    let po: Json;

    before(async () => { a = await item(0); b = await item(0); });

    test("ordering puts the lines' quantity incoming at the destination, with a ledger row each, and not on hand", async () => {
      const made = await make([line(a, 10, "8.00"), line(b, 5, "3.00")]);
      const res = await api("POST", `/purchase-orders/${made.id}/order`, { expectedVersion: made.version });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      po = res.body.purchaseOrder;
      assert.deepEqual([po.status, po.version, typeof po.orderedAt], ["ORDERED", 2, "string"]);
      for (const [id, qty] of [[a, 10], [b, 5]] as const) {
        const l = await level(id);
        assert.deepEqual([l.onHand, l.incoming], [0, qty]);
        const rows = await ledger("purchase_order_line", id);
        assert.deepEqual(rows.map((r) => [r.reason, r.on_hand_delta, r.incoming_delta, r.actor]), [["movement_created", 0, qty, "test owner"]]);
      }
      const levels = await api("GET", `/inventory/levels?inventoryItemId=${a}&locationId=${annex}`);
      assert.deepEqual([levels.body.inventoryLevels[0].available, levels.body.inventoryLevels[0].incoming], [0, 10], "incoming is not sellable");
      const events = (await w.outbox("inventory_levels/update")).filter((e) => e.inventory_item_id === a && e.location_id === annex);
      assert.equal(events.at(-1).incoming, 10);
      const again = await api("POST", `/purchase-orders/${made.id}/order`, {});
      assert.deepEqual([again.status, again.body.userErrors[0].code], [409, "INVALID_PURCHASE_ORDER_STATUS"]);
      assert.equal((await level(a)).incoming, 10, "ordering twice does not count twice");
    });

    test("a partial receipt moves accepted units from incoming to on hand and leaves the order partially received", async () => {
      const first = await receive(po.id, [{ purchaseOrderLineItemId: lineOf(po, a).id, quantity: 4 }]);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const got = first.body.purchaseOrder;
      assert.deepEqual([got.status, lineOf(got, a).receivedQuantity, lineOf(got, b).receivedQuantity, got.totals.received], ["PARTIALLY_RECEIVED", 4, 0, 4]);
      assert.deepEqual([(await level(a)).onHand, (await level(a)).incoming], [4, 6]);
      assert.deepEqual([(await level(b)).onHand, (await level(b)).incoming], [0, 5]);
      const rows = await ledger("purchase_order_receipt", a);
      assert.deepEqual(rows.map((r) => [r.reason, r.on_hand_delta, r.incoming_delta, r.actor]), [["received", 4, -4, "test owner"]]);
      assert.equal(await w.api("GET", `/inventory/levels?inventoryItemId=${a}&locationId=${annex}`).then((r) => r.body.inventoryLevels[0].available), 4, "received stock is sellable");
    });

    test("rejected units leave incoming without becoming on hand; more than is left is a 409 that changes nothing", async () => {
      const rejected = await receive(po.id, [{ purchaseOrderLineItemId: lineOf(po, a).id, quantity: 2, reason: "REJECTED" }]);
      assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
      const got = rejected.body.purchaseOrder;
      assert.deepEqual([got.status, lineOf(got, a).receivedQuantity, lineOf(got, a).rejectedQuantity], ["PARTIALLY_RECEIVED", 4, 2]);
      assert.deepEqual([(await level(a)).onHand, (await level(a)).incoming], [4, 4]);
      assert.deepEqual((await ledger("purchase_order_receipt", a)).map((r) => [r.reason, r.on_hand_delta, r.incoming_delta]), [["received", 4, -4], ["movement_received", 0, -2]]);
      const tooMany = await receive(po.id, [{ purchaseOrderLineItemId: lineOf(po, a).id, quantity: 5 }]);
      assert.deepEqual([tooMany.status, tooMany.body.userErrors[0].code, tooMany.body.userErrors[0].field], [409, "INVALID_QUANTITY_TOO_HIGH", ["input", "lineItems", "0", "quantity"]]);
      const unknown = await receive(po.id, [{ purchaseOrderLineItemId: "00000000-0000-4000-8000-000000000009", quantity: 1 }]);
      assert.deepEqual([unknown.status, unknown.body.userErrors[0].code], [404, "PURCHASE_ORDER_LINE_ITEM_NOT_FOUND"]);
      const twice = await receive(po.id, [{ purchaseOrderLineItemId: lineOf(po, a).id, quantity: 1 }, { purchaseOrderLineItemId: lineOf(po, a).id, quantity: 1 }]);
      assert.equal(twice.status, 400);
      assert.deepEqual([(await level(a)).onHand, (await level(a)).incoming, (await get(po.id)).version], [4, 4, got.version]);
    });

    test("receiving what is left completes the order; nothing is incoming and a received order cannot be received again", async () => {
      const done = await receive(po.id);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      const got = done.body.purchaseOrder;
      assert.deepEqual([got.status, lineOf(got, a).receivedQuantity, lineOf(got, a).rejectedQuantity, lineOf(got, b).receivedQuantity, got.totals.received], ["RECEIVED", 8, 2, 5, 13]);
      assert.deepEqual([(await level(a)).onHand, (await level(a)).incoming, (await level(b)).onHand, (await level(b)).incoming], [8, 0, 5, 0]);
      const again = await receive(po.id);
      assert.deepEqual([again.status, again.body.userErrors[0].code], [409, "INVALID_PURCHASE_ORDER_STATUS"]);
    });

    test("closing a received order is fine and releases nothing; the order ends closed", async () => {
      const rows = await count("cm__inventory_adjustments");
      const closed = await api("POST", `/purchase-orders/${po.id}/close`, {});
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.deepEqual([closed.body.purchaseOrder.status, typeof closed.body.purchaseOrder.closedAt], ["CLOSED", "string"]);
      assert.equal(await count("cm__inventory_adjustments"), rows, "no stock moved");
      const again = await api("POST", `/purchase-orders/${po.id}/close`, {});
      assert.deepEqual([again.status, again.body.userErrors[0].code], [409, "INVALID_PURCHASE_ORDER_STATUS"]);
    });

    test("closing an order that is only partly received releases what is still incoming, once", async () => {
      const c = await item(0);
      const p = await ordered([line(c, 10, "2.00")]);
      assert.equal((await receive(p.id, [{ purchaseOrderLineItemId: p.lineItems[0].id, quantity: 3 }])).status, 200);
      const stale = await api("POST", `/purchase-orders/${p.id}/close`, { expectedVersion: 1 });
      assert.equal(stale.status, 409);
      assert.equal((await level(c)).incoming, 7);
      const closed = await api("POST", `/purchase-orders/${p.id}/close`, {});
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.deepEqual([closed.body.purchaseOrder.status, lineOf(closed.body.purchaseOrder, c).receivedQuantity], ["CLOSED", 3]);
      assert.deepEqual([(await level(c)).onHand, (await level(c)).incoming], [3, 0]);
      assert.deepEqual((await ledger("purchase_order_line", c)).map((r) => [r.reason, r.incoming_delta, r.actor]), [["movement_created", 10, "test owner"], ["movement_canceled", -7, "test owner"]]);
      const late = await receive(p.id);
      assert.equal(late.status, 409, "a closed order takes no more stock");
    });

    test("an order stacks with another order's incoming at the same place", async () => {
      const c = await item(0);
      await ordered([line(c, 4)]);
      await ordered([line(c, 6)]);
      assert.equal((await level(c)).incoming, 10);
    });
  });

  describe("the cost of what is received", () => {
    const shopCost = (...args: Parameters<typeof item>) => item(...args);

    test("with no old cost, the line's cost becomes the item's cost", async () => {
      const c = await shopCost(5);
      assert.equal((await cost(c)).cost, null);
      const p = await ordered([line(c, 10, "8.00")], { destinationLocationId: w.shop.locationId });
      const before = (await cost(c)).version;
      assert.equal((await receive(p.id)).status, 200);
      assert.deepEqual([(await cost(c)).cost, (await cost(c)).version], [800, before + 1]);
    });

    test("with an old cost it is the weighted average of every unit on hand, both locations and the unavailable buckets included, accepted units only", async () => {
      const c = await shopCost(6);
      assert.equal((await w.api("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta: 2, inventoryItemId: c, locationId: annex }] })).status, 200);
      assert.equal((await w.api("POST", "/inventory/adjustments", { reason: "damaged", name: "damaged", changes: [{ delta: 2, inventoryItemId: c, locationId: w.shop.locationId }] })).status, 200);
      await w.t.pool.query("update base.cm__variants set cost_minor = 1000 where org_id = $1 and id = $2", [w.shop.orgId, c]);
      // 6 + 2 + 2 damaged = 10 units at 10.00 on hand now
      const p = await ordered([line(c, 10, "20.00")]);
      const lineId = p.lineItems[0].id;
      assert.equal((await receive(p.id, [{ purchaseOrderLineItemId: lineId, quantity: 5 }])).status, 200);
      assert.equal((await cost(c)).cost, 1333, "(10 x 10.00 + 5 x 20.00) / 15, rounded to the minor unit");
      const v = (await cost(c)).version;
      assert.equal((await receive(p.id, [{ purchaseOrderLineItemId: lineId, quantity: 1, reason: "REJECTED" }])).status, 200);
      assert.deepEqual([(await cost(c)).cost, (await cost(c)).version], [1333, v], "rejected units cost nothing and change nothing");
      assert.equal((await receive(p.id)).status, 200);
      assert.equal((await cost(c)).cost, 1473, "(15 x 13.33 + 4 x 20.00) / 19");
    });

    test("with an old cost but no stock, the line's cost is the cost", async () => {
      const c = await shopCost(0);
      await w.t.pool.query("update base.cm__variants set cost_minor = 5000 where org_id = $1 and id = $2", [w.shop.orgId, c]);
      const p = await ordered([line(c, 3, "7.25")]);
      assert.equal((await receive(p.id)).status, 200);
      assert.equal((await cost(c)).cost, 725);
    });

    test("an order in another currency leaves the cost alone", async () => {
      const c = await shopCost(4);
      await w.t.pool.query("update base.cm__variants set cost_minor = 1200 where org_id = $1 and id = $2", [w.shop.orgId, c]);
      const v = (await cost(c)).version;
      const p = await ordered([line(c, 5, "99.00")], { currencyCode: "USD" });
      const done = await receive(p.id);
      assert.deepEqual([done.status, done.body.purchaseOrder.status, (await level(c)).onHand], [200, "RECEIVED", 5]);
      assert.deepEqual([(await cost(c)).cost, (await cost(c)).version], [1200, v]);
    });
  });

  describe("reading", () => {
    test("lists newest first with a status filter, a search and a cursor", async () => {
      const all = await api("GET", "/purchase-orders?limit=500");
      assert.equal(all.status, 200);
      const numbers = all.body.purchaseOrders.map((p: Json) => p.number);
      assert.deepEqual(numbers, [...numbers].sort((x, y) => y - x));
      assert.deepEqual(all.body.pageInfo, { nextCursor: null });
      const drafts = await api("GET", "/purchase-orders?status=DRAFT&limit=500");
      assert.ok(drafts.body.purchaseOrders.length >= 1 && drafts.body.purchaseOrders.every((p: Json) => p.status === "DRAFT"));
      assert.equal((await api("GET", "/purchase-orders?status=SHIPPED")).status, 400);
      assert.deepEqual((await api("GET", "/purchase-orders?q=%23PO1001")).body.purchaseOrders.map((p: Json) => p.name), ["#PO1001"]);
      assert.ok((await api("GET", "/purchase-orders?q=acme")).body.purchaseOrders.length >= 1);
      assert.deepEqual((await api("GET", "/purchase-orders?q=nobody-at-all")).body.purchaseOrders, []);
      const page = await api("GET", "/purchase-orders?limit=2");
      assert.equal(page.body.purchaseOrders.length, 2);
      const next = await api("GET", `/purchase-orders?limit=2&after=${page.body.pageInfo.nextCursor}`);
      assert.ok(next.body.purchaseOrders.every((p: Json) => p.number < page.body.purchaseOrders[1].number));
      assert.equal((await api("GET", "/purchase-orders/00000000-0000-4000-8000-000000000009")).status, 404);
    });
  });

  describe("events, the actor and the invariants", () => {
    test("each change queued its purchase_orders event, valid against the catalogue", async () => {
      const verbs = ["create", "update", "order", "receive", "close", "delete"];
      for (const verb of verbs) {
        const topic = `purchase_orders/${verb}` as keyof typeof EVENT_CATALOGUE;
        assert.ok((TOPICS as string[]).includes(topic), topic);
        const events = await w.outbox(topic);
        assert.ok(events.length >= 1, `${topic} was queued`);
        for (const e of events) assert.deepEqual(problems(EVENT_CATALOGUE[topic].payload, e), [], topic);
        assert.deepEqual(EVENT_CATALOGUE[topic].emittedBy, [`cm.purchase_order.${verb}`]);
      }
      const levels = await w.outbox("inventory_levels/update");
      for (const e of levels) assert.deepEqual(problems(EVENT_CATALOGUE["inventory_levels/update"].payload, e), []);
      for (const verb of ["order", "receive", "close"]) assert.ok(EVENT_CATALOGUE["inventory_levels/update"].emittedBy.includes(`cm.purchase_order.${verb}`), verb);
      const [created] = await w.outbox("purchase_orders/create");
      assert.deepEqual([created.name, created.status, created.supplierName, created.destinationLocationId], ["#PO1001", "DRAFT", "Acme Supply", annex]);
    });

    test("every stock change an order made names who made it", async () => {
      const rows = (await w.t.pool.query("select distinct actor, reason from base.cm__inventory_adjustments where org_id = $1 and ref_type like 'purchase_order%' order by 2", [w.shop.orgId])).rows;
      assert.deepEqual(rows.map((r) => r.reason), ["movement_canceled", "movement_created", "movement_received", "received"]);
      assert.ok(rows.every((r) => r.actor === "test owner"));
    });

    test("an agent's request is decided by policy: ordering runs, deleting waits for a person", async () => {
      const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
      const agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
      const as = (method: string, path: string, body: unknown) => call(w.shop.orgId, agent, method, path, body);
      const made = await as("POST", "/purchase-orders", draft([line(hat.variants[0].id, 1)]));
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const id = made.body.purchaseOrder.id;
      assert.equal((await as("POST", `/purchase-orders/${id}/order`, {})).status, 200);
      const live = await ordered([line(hat.variants[0].id, 1)]);
      const del = await as("POST", `/purchase-orders/${live.id}/close`, {});
      assert.equal(del.status, 200, JSON.stringify(del.body));
      const draftOnly = await make([line(hat.variants[0].id, 1)]);
      const waits = await as("DELETE", `/purchase-orders/${draftOnly.id}`, { expectedVersion: draftOnly.version });
      assert.equal(waits.status, 202, JSON.stringify(waits.body));
      assert.equal((await api("GET", `/purchase-orders/${draftOnly.id}`)).status, 200, "still there until a person approves");
    });

    test("the same Idempotency-Key on a receive is one receipt: the replay answers as the first call did and changes nothing", async () => {
      const c = await item(0);
      const p = await ordered([line(c, 10, "4.00")]);
      const key = { "idempotency-key": `po-receive-${Math.random().toString(36).slice(2)}` };
      const body = [{ purchaseOrderLineItemId: p.lineItems[0].id, quantity: 4 }];
      const first = await receive(p.id, body, key);
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const rows = await count("cm__inventory_adjustments");
      const second = await receive(p.id, body, key);
      assert.deepEqual([second.status, second.body], [first.status, first.body]);
      assert.equal(await count("cm__inventory_adjustments"), rows);
      assert.deepEqual([(await level(c)).onHand, (await level(c)).incoming], [4, 6]);
      const other = await receive(p.id, [{ purchaseOrderLineItemId: p.lineItems[0].id, quantity: 5 }], key);
      assert.equal(other.status, 409, "the same key with another body is refused");
      assert.equal((await level(c)).onHand, 4);
    });

    test("every invariant holds: the ledger matches the levels and incoming", async () => {
      const violations = await checkInvariants(w.t.pool);
      assert.equal(violations.length, 0, formatViolations(violations));
    });
  });

  test("another shop cannot read or change a purchase order, or name this shop's items and locations", async () => {
    const other = await seedShop(w.t.db, { stockA: 5 });
    const keyB = testKey("purchase-orders-shop-b");
    await seedKey(w.t.db, other.orgId, keyB);
    const b = (method: string, path: string, body?: unknown) => call(other.orgId, keyB, method, path, body);
    const po = await ordered([line(hat.variants[0].id, 3)]);
    const mine = await get(po.id);
    const before = [await count("cm__purchase_orders"), await count("cm__inventory_adjustments"), await count("cm__outbox")];
    assert.deepEqual((await b("GET", "/purchase-orders")).body.purchaseOrders, []);
    assert.equal((await b("GET", `/purchase-orders/${po.id}`)).status, 404);
    for (const [method, path, body] of [
      ["PATCH", `/purchase-orders/${po.id}`, { expectedVersion: mine.version, note: "mine now" }],
      ["POST", `/purchase-orders/${po.id}/receive`, {}],
      ["POST", `/purchase-orders/${po.id}/close`, {}],
      ["POST", `/purchase-orders/${po.id}/order`, {}],
      ["DELETE", `/purchase-orders/${po.id}`, { expectedVersion: mine.version }],
    ] as const) {
      assert.equal((await b(method, path, body)).status, 404, `${method} ${path}`);
    }
    const stolenItem = await b("POST", "/purchase-orders", draft([line(hat.variants[0].id, 1)], { destinationLocationId: other.locationId }));
    assert.deepEqual([stolenItem.status, stolenItem.body.userErrors[0].code], [404, "INVENTORY_ITEM_NOT_FOUND"]);
    const stolenPlace = await b("POST", "/purchase-orders", draft([line(other.A.id, 1)], { destinationLocationId: annex }));
    assert.deepEqual([stolenPlace.status, stolenPlace.body.userErrors[0].code], [404, "LOCATION_NOT_FOUND"]);
    assert.deepEqual([await count("cm__purchase_orders"), await count("cm__inventory_adjustments"), await count("cm__outbox")], before);
    assert.deepEqual(await get(po.id), mine, "this shop's order is untouched");
    assert.equal(await count("cm__purchase_orders", other.orgId), 0);
    const ownB = await b("POST", "/purchase-orders", draft([line(other.A.id, 2)], { destinationLocationId: other.locationId }));
    assert.equal(ownB.status, 201, JSON.stringify(ownB.body));
    assert.equal(ownB.body.purchaseOrder.name, "#PO1001", "each shop numbers its own orders");
  });

  test("one receive call can split a line into good and rejected units, and closing works for an item that stopped being tracked", async () => {
    const a = await item(0);
    const po = await ordered([line(a, 10, "2.00")]);
    const lineId = lineOf(po, a).id;
    const tooMuch = await receive(po.id, [{ purchaseOrderLineItemId: lineId, quantity: 8 }, { purchaseOrderLineItemId: lineId, quantity: 3, reason: "REJECTED" }]);
    assert.deepEqual([tooMuch.status, tooMuch.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_HIGH"]);
    assert.equal((await level(a)).incoming, 10, "a refused receipt changes nothing");
    const split = await receive(po.id, [{ purchaseOrderLineItemId: lineId, quantity: 6 }, { purchaseOrderLineItemId: lineId, quantity: 2, reason: "REJECTED" }]);
    assert.equal(split.status, 200, JSON.stringify(split.body));
    const got = await get(po.id);
    assert.deepEqual([got.status, lineOf(got, a).receivedQuantity, lineOf(got, a).rejectedQuantity, (await level(a)).onHand, (await level(a)).incoming], ["PARTIALLY_RECEIVED", 6, 2, 6, 2]);
    await w.t.pool.query("update base.cm__variants set inventory_tracked = false where org_id = $1 and id = $2", [w.shop.orgId, a]);
    const closed = await api("POST", `/purchase-orders/${po.id}/close`, {});
    assert.equal(closed.status, 200, JSON.stringify(closed.body));
    assert.equal((await level(a)).incoming, 0, "what was still on its way is released even though the item is no longer tracked");
  });
});
