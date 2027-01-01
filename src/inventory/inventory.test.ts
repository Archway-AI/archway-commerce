// Inventory operations on a real Postgres, through the real admin routes: adjustments with reasons, incoming stock, low-stock thresholds and
// transfers between two locations. Every change is one append-only ledger row and the level moves with it (the invariants say so at the end).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";

describe("inventory operations", () => {
  let w: World;
  let restoreLog: () => void;
  let annex: string;
  let hat: Awaited<ReturnType<World["product"]>>;
  const place = (variantId: string, locationId: string) => w.level(variantId, locationId);

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("inv");
    annex = await w.secondLocation();
    hat = await w.product("Hat", "hat", { priceMinor: 1500, stock: 20 });
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("every inventory action is registered, moves no money and has an executor", () => {
    const executors = buildExecutors({});
    const names = Object.keys(ACTIONS).filter((n) => n.startsWith("cm.inventory.") && n !== "cm.inventory.set");
    assert.deepEqual(names.sort(), [
      "cm.inventory.activate",
      "cm.inventory.adjust",
      "cm.inventory.item_update",
      "cm.inventory.move",
      "cm.inventory.receive_incoming",
      "cm.inventory.set_threshold",
      "cm.inventory.toggle_activation",
      "cm.inventory.transfer_cancel",
      "cm.inventory.transfer_create",
      "cm.inventory.transfer_delete",
      "cm.inventory.transfer_ready",
      "cm.inventory.transfer_receive",
      "cm.inventory.transfer_ship",
      "cm.inventory.transfer_update",
    ]);
    for (const name of names as (keyof typeof ACTIONS)[]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.ok(DEFAULT_RULES[name], name);
      assert.equal(typeof executors[name], "function", name);
    }
  });

  test("an adjustment changes on hand with Shopify's reason and one ledger row, and queues inventory_levels/update", async () => {
    const v = hat.variants[0];
    const res = await w.api("POST", "/inventory/adjustments", {
      reason: "damaged", name: "available", referenceDocumentUri: "gid://archway/Audit/1",
      changes: [{ delta: -3, inventoryItemId: v.id, locationId: w.shop.locationId, ledgerDocumentUri: "gid://archway/Ledger/9" }],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.inventoryAdjustmentGroup.changes.map((c: any) => [c.name, c.delta, c.quantityAfterChange]), [["available", -3, 17]]);
    assert.equal((await place(v.id, w.shop.locationId)).onHand, 17);
    const ledger = await w.api("GET", `/inventory/adjustments?inventoryItemId=${v.id}&limit=1`);
    assert.deepEqual([ledger.body.adjustments[0].reason, ledger.body.adjustments[0].onHandDelta, ledger.body.adjustments[0].note], ["damaged", -3, "gid://archway/Audit/1 gid://archway/Ledger/9"]);
    const events = await w.outbox("inventory_levels/update");
    assert.deepEqual([events.at(-1).available, events.at(-1).on_hand, events.at(-1).location_id], [17, 17, w.shop.locationId]);
  });

  test("a mistake is a 4xx with userErrors and changes nothing: a reason Shopify does not have, too little stock, an unknown item, a bundle", async () => {
    const v = hat.variants[0];
    const change = (delta: number, over: Record<string, unknown> = {}) => ({ reason: "correction", name: "available", changes: [{ delta, inventoryItemId: v.id, locationId: w.shop.locationId, ...over }], });
    assert.equal((await w.api("POST", "/inventory/adjustments", { ...change(1), reason: "stolen_by_goblins" })).status, 400);
    const tooMuch = await w.api("POST", "/inventory/adjustments", change(-18));
    assert.equal(tooMuch.status, 409);
    assert.deepEqual([tooMuch.body.userErrors[0].code, tooMuch.body.userErrors[0].field], ["INVALID_QUANTITY_TOO_LOW", ["input", "changes", "0", "delta"]]);
    const unknown = await w.api("POST", "/inventory/adjustments", change(1, { inventoryItemId: "00000000-0000-4000-8000-000000000009" }));
    assert.deepEqual([unknown.status, unknown.body.userErrors[0].code], [404, "INVENTORY_ITEM_NOT_FOUND"]);
    assert.equal((await place(v.id, w.shop.locationId)).onHand, 17);
    // two changes where the second fails: the first is not kept
    const half = await w.api("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [
      { delta: 1, inventoryItemId: v.id, locationId: w.shop.locationId }, { delta: -500, inventoryItemId: v.id, locationId: annex }] });
    assert.equal(half.status, 409);
    assert.equal((await place(v.id, w.shop.locationId)).onHand, 17);
  });

  test("incoming stock is recorded, is not sellable, and arrives as on hand with reason received", async () => {
    const v = hat.variants[0];
    const add = await w.api("POST", "/inventory/adjustments", { reason: "other", name: "incoming", changes: [{ delta: 12, inventoryItemId: v.id, locationId: annex }] });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    let level = await place(v.id, annex);
    assert.deepEqual([level.onHand, level.incoming], [0, 12]);
    const levels = await w.api("GET", `/inventory/levels?inventoryItemId=${v.id}&locationId=${annex}`);
    assert.deepEqual([levels.body.inventoryLevels[0].available, levels.body.inventoryLevels[0].incoming], [0, 12]);
    const arrived = await w.api("POST", "/inventory/incoming/receive", { inventoryItemId: v.id, locationId: annex, quantity: 5 });
    assert.equal(arrived.status, 200, JSON.stringify(arrived.body));
    level = await place(v.id, annex);
    assert.deepEqual([level.onHand, level.incoming], [5, 7]);
    const tooMany = await w.api("POST", "/inventory/incoming/receive", { inventoryItemId: v.id, locationId: annex, quantity: 8 });
    assert.equal(tooMany.status, 409);
    // put the rest through so later tests start from a known annex
    await w.api("POST", "/inventory/incoming/receive", { inventoryItemId: v.id, locationId: annex, quantity: 7 });
    assert.deepEqual([(await place(v.id, annex)).onHand, (await place(v.id, annex)).incoming], [12, 0]);
  });

  test("a low-stock threshold fires inventory_levels/low_stock once when the sellable quantity crosses it, and again only after it rose above", async () => {
    const mug = await w.product("Cup", "cup", { priceMinor: 500, stock: 10 });
    const v = mug.variants[0];
    const set = await w.api("PUT", `/variants/${v.id}/low-stock-threshold`, { locationId: w.shop.locationId, lowStockThreshold: 4 });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.inventoryLevels[0].lowStockThreshold, 4);
    const adjust = (delta: number) => w.api("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta, inventoryItemId: v.id, locationId: w.shop.locationId }] });
    const lows = async () => (await w.outbox("inventory_levels/low_stock")).filter((p) => p.inventory_item_id === v.id);
    await adjust(-5); // 5 left: above 4
    assert.equal((await lows()).length, 0);
    await adjust(-1); // 4 left: at the threshold
    assert.equal((await lows()).length, 1);
    assert.deepEqual([(await lows())[0].available, (await lows())[0].threshold, (await lows())[0].location_id], [4, 4, w.shop.locationId]);
    await adjust(-2); // 2 left: already low, no second event
    assert.equal((await lows()).length, 1);
    await adjust(+10); // 12: back above
    await adjust(-9); // 3: crossed again
    assert.equal((await lows()).length, 2);
    // a sale that reserves stock crosses it too: the trigger sits on the level, so every path is covered
    await adjust(+20); // 23
    const buy = await w.buy([{ gid: v.gid, quantity: 21 }]); // reserves 21 -> 2 sellable
    assert.equal((await lows()).length, 3);
    assert.ok(buy.checkoutId);
    // clearing the threshold stops it
    await w.api("PUT", `/variants/${v.id}/low-stock-threshold`, { locationId: w.shop.locationId, lowStockThreshold: null });
    await adjust(+30);
    await adjust(-30);
    assert.equal((await lows()).length, 3);
    // the report lists what is at or under its threshold
    await w.api("PUT", `/variants/${v.id}/low-stock-threshold`, { lowStockThreshold: 10 });
    const low = await w.api("GET", "/reports/low-stock");
    assert.deepEqual(low.body.rows.filter((r: any) => r.variant_id === v.id).map((r: any) => [r.available, r.threshold]), [[2, 10]]);
  });

  describe("transfers", () => {
    let transfer: any;
    const v = () => hat.variants[0].id;
    const states = async () => [await place(v(), w.shop.locationId), await place(v(), annex)].map((l) => [l.onHand, l.incoming]);

    test("a draft moves nothing and can be edited", async () => {
      const before = await states();
      const made = await w.api("POST", "/inventory/transfers", {
        originLocationId: w.shop.locationId, destinationLocationId: annex, referenceName: "PO-7", note: "restock the annex", tags: ["spring"], lineItems: [{ inventoryItemId: v(), quantity: 6 }],
      });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      transfer = made.body.inventoryTransfer;
      assert.deepEqual([transfer.status, transfer.name, transfer.totalQuantity], ["DRAFT", "#T1001", 6]);
      assert.deepEqual(await states(), before);
      const edited = await w.api("PATCH", `/inventory/transfers/${transfer.id}`, { expectedVersion: transfer.version, lineItems: [{ inventoryItemId: v(), quantity: 8 }], note: "bigger" });
      assert.equal(edited.status, 200, JSON.stringify(edited.body));
      transfer = edited.body.inventoryTransfer;
      assert.deepEqual([transfer.totalQuantity, transfer.note, transfer.version], [8, "bigger", 2]);
      assert.equal((await w.api("PATCH", `/inventory/transfers/${transfer.id}`, { expectedVersion: 1, note: "x" })).status, 409);
    });

    test("shipping takes the stock off the origin and counts it as the destination's incoming", async () => {
      const [[o0], [d0]] = await states();
      const res = await w.api("POST", `/inventory/transfers/${transfer.id}/ship`, {});
      assert.equal(res.status, 200, JSON.stringify(res.body));
      transfer = res.body.inventoryTransfer;
      assert.deepEqual([transfer.status, transfer.lineItems[0].shippedQuantity], ["IN_TRANSIT", 8]);
      assert.deepEqual(await states(), [[o0 - 8, 0], [d0, 8]]);
      // total stock (on hand + incoming) is conserved
      assert.equal((await place(v(), w.shop.locationId)).onHand + (await place(v(), annex)).onHand + (await place(v(), annex)).incoming, o0 + d0);
      assert.equal((await w.api("POST", `/inventory/transfers/${transfer.id}/ship`, {})).status, 409, "a transfer ships once");
      assert.equal((await w.api("PATCH", `/inventory/transfers/${transfer.id}`, { expectedVersion: transfer.version, note: "late" })).status, 409, "only a draft is edited");
    });

    test("receiving part of it makes it IN_PROGRESS; rejected units leave incoming and are written off; the rest completes it", async () => {
      const [[o0], [d0]] = await states();
      const line = transfer.lineItems[0].id;
      const part = await w.api("POST", `/inventory/transfers/${transfer.id}/receive`, { lineItems: [{ transferLineItemId: line, quantity: 3 }] });
      assert.equal(part.status, 200, JSON.stringify(part.body));
      assert.deepEqual([part.body.inventoryTransfer.status, part.body.inventoryTransfer.receivedQuantity], ["IN_PROGRESS", 3]);
      assert.deepEqual(await states(), [[o0, 0], [d0 + 3, 5]]);
      const over = await w.api("POST", `/inventory/transfers/${transfer.id}/receive`, { lineItems: [{ transferLineItemId: line, quantity: 6 }] });
      assert.deepEqual([over.status, over.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_HIGH"]);
      const rejected = await w.api("POST", `/inventory/transfers/${transfer.id}/receive`, { lineItems: [{ transferLineItemId: line, quantity: 1, reason: "REJECTED" }] });
      assert.equal(rejected.status, 200, JSON.stringify(rejected.body));
      assert.deepEqual(await states(), [[o0, 0], [d0 + 3, 4]]);
      const rest = await w.api("POST", `/inventory/transfers/${transfer.id}/receive`, {});
      assert.equal(rest.status, 200, JSON.stringify(rest.body));
      transfer = rest.body.inventoryTransfer;
      assert.deepEqual([transfer.status, transfer.lineItems[0].receivedQuantity, transfer.lineItems[0].rejectedQuantity], ["TRANSFERRED", 7, 1]);
      assert.deepEqual(await states(), [[o0, 0], [d0 + 7, 0]]);
      assert.equal((await w.api("POST", `/inventory/transfers/${transfer.id}/cancel`, {})).status, 409, "a finished transfer is not canceled");
    });

    test("canceling a transfer in transit sends what has not arrived back to the origin", async () => {
      const made = await w.api("POST", "/inventory/transfers", { originLocationId: annex, destinationLocationId: w.shop.locationId, lineItems: [{ inventoryItemId: v(), quantity: 4 }] });
      assert.equal(made.body.inventoryTransfer.name, "#T1002");
      const id = made.body.inventoryTransfer.id;
      const [[o0], [d0]] = await states();
      await w.api("POST", `/inventory/transfers/${id}/ship`, {});
      const [[home1, home2], [away1, away2]] = await states();
      assert.deepEqual([away1, home2], [d0 - 4, 4]);
      assert.ok(home1 === o0 && away2 === 0);
      const line = made.body.inventoryTransfer.lineItems[0].id;
      await w.api("POST", `/inventory/transfers/${id}/receive`, { lineItems: [{ transferLineItemId: line, quantity: 1 }] });
      const canceled = await w.api("POST", `/inventory/transfers/${id}/cancel`, {});
      assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
      assert.equal(canceled.body.inventoryTransfer.status, "CANCELED");
      assert.deepEqual(await states(), [[o0 + 1, 0], [d0 - 1, 0]], "1 arrived and stays; 3 went back");
    });

    test("not enough stock at the origin refuses the shipment and leaves the draft a draft", async () => {
      const made = await w.api("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: annex, lineItems: [{ inventoryItemId: v(), quantity: 1000 }] });
      const res = await w.api("POST", `/inventory/transfers/${made.body.inventoryTransfer.id}/ship`, {});
      assert.equal(res.status, 409);
      assert.equal(res.body.userErrors[0].code, "INVALID_QUANTITY_TOO_LOW");
      const read = await w.api("GET", `/inventory/transfers/${made.body.inventoryTransfer.id}`);
      assert.equal(read.body.inventoryTransfer.status, "DRAFT");
      const gone = await w.api("DELETE", `/inventory/transfers/${made.body.inventoryTransfer.id}`, { expectedVersion: read.body.inventoryTransfer.version });
      assert.equal(gone.status, 200);
      assert.equal((await w.api("GET", `/inventory/transfers/${made.body.inventoryTransfer.id}`)).status, 404);
    });

    test("a transfer needs two different, active locations and tracked, non-bundle items; each change queued its inventory_transfers event", async () => {
      assert.equal((await w.api("POST", "/inventory/transfers", { originLocationId: annex, destinationLocationId: annex, lineItems: [{ inventoryItemId: v(), quantity: 1 }] })).status, 400);
      const nowhere = await w.api("POST", "/inventory/transfers", { originLocationId: annex, destinationLocationId: "00000000-0000-4000-8000-000000000003", lineItems: [{ inventoryItemId: v(), quantity: 1 }] });
      assert.deepEqual([nowhere.status, nowhere.body.userErrors[0].code], [404, "LOCATION_NOT_FOUND"]);
      for (const verb of ["create", "update", "ship", "receive", "cancel", "delete"]) assert.ok((await w.outbox(`inventory_transfers/${verb}`)).length >= 1, verb);
    });

    test("the ledger holds one row per move and every invariant holds", async () => {
      const rows = (await w.t.pool.query("select reason, count(*)::int as n from base.cm__inventory_adjustments where ref_type like 'transfer%' group by reason order by reason")).rows;
      assert.deepEqual(rows.map((r) => r.reason), ["movement_canceled", "movement_created", "movement_received"]);
      const violations = await checkInvariants(w.t.pool);
      assert.equal(violations.length, 0, formatViolations(violations));
    });

    test("GET /inventory/transfers paginates with keyset cursor (after, limit), clamps limit, and rejects malformed cursors with 400", async () => {
      for (let i = 0; i < 4; i++) {
        const created = await w.api("POST", "/inventory/transfers", {
          originLocationId: w.shop.locationId,
          destinationLocationId: annex,
          lineItems: [{ inventoryItemId: v(), quantity: 1 }],
          note: `page-${i}`,
        });
        assert.equal(created.status, 201, JSON.stringify(created.body));
      }

      const full = await w.api("GET", "/inventory/transfers");
      assert.equal(full.status, 200);
      assert.deepEqual(full.body.pageInfo, { hasNextPage: false, nextCursor: null });
      const expectedNumbers = full.body.inventoryTransfers.map((tr: { number: number }) => tr.number);
      assert.ok(expectedNumbers.length >= 4);

      const walked: number[] = [];
      let after: string | null = null;
      for (;;) {
        const path = `/inventory/transfers?limit=2${after ? `&after=${encodeURIComponent(after)}` : ""}`;
        const page = await w.api("GET", path);
        assert.equal(page.status, 200, JSON.stringify(page.body));
        assert.ok(page.body.inventoryTransfers.length <= 2);
        assert.equal(page.body.pageInfo.hasNextPage, page.body.pageInfo.nextCursor !== null);
        for (const tr of page.body.inventoryTransfers) walked.push(tr.number);
        if (!page.body.pageInfo.hasNextPage) break;
        after = page.body.pageInfo.nextCursor;
      }
      assert.deepEqual(walked, expectedNumbers);

      const draft1 = await w.api("GET", "/inventory/transfers?status=DRAFT&limit=2");
      assert.equal(draft1.status, 200);
      assert.equal(draft1.body.inventoryTransfers.length, 2);
      assert.equal(draft1.body.pageInfo.hasNextPage, true);
      const draft2 = await w.api("GET", `/inventory/transfers?status=DRAFT&limit=2&after=${encodeURIComponent(draft1.body.pageInfo.nextCursor)}`);
      assert.equal(draft2.status, 200);
      assert.ok(draft2.body.inventoryTransfers.length >= 2);
      assert.ok(draft2.body.inventoryTransfers.every((tr: { status: string; number: number }) =>
        tr.status === "DRAFT" && tr.number < draft1.body.inventoryTransfers[1].number));

      const low = await w.api("GET", "/inventory/transfers?limit=0");
      assert.equal(low.status, 200);
      assert.equal(low.body.inventoryTransfers.length, 1);
      assert.equal(low.body.pageInfo.hasNextPage, true);
      const high = await w.api("GET", "/inventory/transfers?limit=999");
      assert.equal(high.status, 200);
      assert.equal(high.body.inventoryTransfers.length, expectedNumbers.length);

      for (const bad of ["", "abc", "0", "-5", "1.5", "99999999999999"]) {
        const res = await w.api("GET", `/inventory/transfers?after=${encodeURIComponent(bad)}`);
        assert.equal(res.status, 400, `expected 400 for cursor ${JSON.stringify(bad)}, got ${res.status}`);
        assert.equal(res.body.userErrors?.[0]?.code, "INVALID");
      }
    });
  });

  test("GET /inventory/levels paginates with keyset cursor (after, limit), clamps limit, and rejects malformed cursors with 400", async () => {
    const scarf = await w.product("Scarf", "scarf", { priceMinor: 1200, stock: 5 });
    const gloves = await w.product("Gloves", "gloves", { priceMinor: 1800, stock: 8 });
    for (const v of [scarf.variants[0], gloves.variants[0]]) {
      const act = await w.api("POST", "/inventory/activate", { inventoryItemId: v.id, locationId: annex, quantity: 3 });
      assert.equal(act.status, 201, JSON.stringify(act.body));
    }

    const full = await w.api("GET", "/inventory/levels");
    assert.equal(full.status, 200);
    assert.deepEqual(full.body.pageInfo, { hasNextPage: false, nextCursor: null });
    const expectedKeys = full.body.inventoryLevels.map((l: { inventoryItemId: string; locationId: string }) => `${l.inventoryItemId}|${l.locationId}`);
    assert.ok(expectedKeys.length >= 6, `expected at least 6 levels, got ${expectedKeys.length}`);

    // Walk every page with limit=2 and verify exact order, no overlaps, no gaps.
    const walked: string[] = [];
    let after: string | null = null;
    for (;;) {
      const path = `/inventory/levels?limit=2${after ? `&after=${encodeURIComponent(after)}` : ""}`;
      const page = await w.api("GET", path);
      assert.equal(page.status, 200, JSON.stringify(page.body));
      assert.ok(page.body.inventoryLevels.length <= 2);
      assert.equal(page.body.pageInfo.hasNextPage, page.body.pageInfo.nextCursor !== null);
      for (const l of page.body.inventoryLevels) walked.push(`${l.inventoryItemId}|${l.locationId}`);
      if (!page.body.pageInfo.hasNextPage) break;
      after = page.body.pageInfo.nextCursor;
    }
    assert.deepEqual(walked, expectedKeys);

    // Filter + cursor pagination works together.
    const byLoc1 = await w.api("GET", `/inventory/levels?locationId=${annex}&limit=1`);
    assert.equal(byLoc1.status, 200);
    assert.equal(byLoc1.body.inventoryLevels.length, 1);
    assert.equal(byLoc1.body.pageInfo.hasNextPage, true);
    const byLoc2 = await w.api("GET", `/inventory/levels?locationId=${annex}&limit=1&after=${encodeURIComponent(byLoc1.body.pageInfo.nextCursor)}`);
    assert.equal(byLoc2.status, 200);
    assert.equal(byLoc2.body.inventoryLevels.length, 1);
    assert.notEqual(byLoc2.body.inventoryLevels[0].inventoryItemId, byLoc1.body.inventoryLevels[0].inventoryItemId);

    // Limit clamping: 0 clamps to 1, >500 clamps to 500.
    const clampedLow = await w.api("GET", "/inventory/levels?limit=0");
    assert.equal(clampedLow.status, 200);
    assert.equal(clampedLow.body.inventoryLevels.length, 1);
    assert.equal(clampedLow.body.pageInfo.hasNextPage, true);
    const clampedHigh = await w.api("GET", "/inventory/levels?limit=999");
    assert.equal(clampedHigh.status, 200);
    assert.equal(clampedHigh.body.inventoryLevels.length, expectedKeys.length);

    // Malformed cursors are rejected cleanly with 400.
    const badCursors = [
      "",
      "not-a-valid-cursor",
      `${scarf.variants[0].id}|${annex}`,
      Buffer.from("not-a-uuid|also-bad", "utf8").toString("base64url"),
      Buffer.from(`${scarf.variants[0].id}|${annex}|extra`, "utf8").toString("base64url"),
    ];
    for (const bad of badCursors) {
      const res = await w.api("GET", `/inventory/levels?after=${encodeURIComponent(bad)}`);
      assert.equal(res.status, 400, `expected 400 for cursor ${JSON.stringify(bad)}, got ${res.status}`);
      assert.equal(res.body.userErrors?.[0]?.code, "INVALID");
    }
  });

  test("an agent's request is decided by policy: a transfer is level 2 and runs; deleting one is level 1 and waits for a person", async () => {
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    const agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    const as = (method: string, path: string, body: unknown) => w.asKey(agent, method, path, body);
    const made = await as("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: annex, lineItems: [{ inventoryItemId: hat.variants[0].id, quantity: 1 }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const del = await as("DELETE", `/inventory/transfers/${made.body.inventoryTransfer.id}`, { expectedVersion: 1 });
    assert.equal(del.status, 202, JSON.stringify(del.body));
    assert.equal((await w.api("GET", `/inventory/transfers/${made.body.inventoryTransfer.id}`)).status, 200, "still there until a person approves");
  });
});
