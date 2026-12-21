// Unavailable stock (damaged, quality control, safety stock, other), inventoryMoveQuantities, the richer ledger and the per-location items read, on a real
// Postgres through the real admin routes. See docs/inventory-states.md: `on_hand` in the API is the sellable pool plus the four buckets.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { problems } from "../events/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";

describe("unavailable inventory states", () => {
  let w: World;
  let restoreLog: () => void;
  let annex: string;
  let hat: Awaited<ReturnType<World["product"]>>;
  let v: string;
  const here = () => w.shop.locationId;

  const adjust = (name: string, delta: number, over: Record<string, unknown> = {}, locationId: string = here(), item: string = v) =>
    w.api("POST", "/inventory/adjustments", { reason: "correction", name, changes: [{ delta, inventoryItemId: item, locationId }], ...over });
  const side = (name: string, locationId: string = here(), inventoryItemId: string = v, extra: Record<string, unknown> = {}) => ({ locationId, inventoryItemId, name, ...extra });
  const move = (quantity: number, from: string, to: string, over: Record<string, unknown> = {}) =>
    w.api("POST", "/inventory/moves", { reason: "other", changes: [{ quantity, from: side(from), to: side(to) }], ...over });
  const state = async (item: string = v, locationId: string = here()) => {
    const l = await w.level(item, locationId);
    return { pool: l.onHand, damaged: l.damaged, qc: l.qualityControl, safety: l.safetyStock, other: l.otherUnavailable };
  };
  const ledgerCount = async () => Number((await w.t.pool.query("select count(*) n from base.cm__inventory_adjustments")).rows[0].n);
  const apiLevel = async (item: string = v, locationId: string = here()) => (await w.api("GET", `/inventory/levels?inventoryItemId=${item}&locationId=${locationId}`)).body.inventoryLevels[0];

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("invu");
    annex = await w.secondLocation();
    hat = await w.product("Hat", "hat", { priceMinor: 1500, stock: 20 });
    v = hat.variants[0].id;
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("the move action is registered at level 2, moves no money and has an executor", () => {
    assert.equal(ACTIONS["cm.inventory.move"].movesMoney, false);
    assert.equal(DEFAULT_RULES["cm.inventory.move"].level, 2);
    assert.equal(typeof buildExecutors({})["cm.inventory.move"], "function");
  });

  test("adjusting a bucket changes the bucket only; the API's on_hand is the pool plus the buckets; the ledger row names the bucket and who did it", async () => {
    const res = await adjust("damaged", 3, { reason: "damaged", referenceDocumentUri: "gid://archway/Audit/7" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.inventoryAdjustmentGroup.changes.map((c: any) => [c.name, c.delta, c.quantityAfterChange]), [["damaged", 3, 3]]);
    assert.deepEqual(await state(), { pool: 20, damaged: 3, qc: 0, safety: 0, other: 0 });
    const level = await apiLevel();
    assert.deepEqual([level.onHand, level.available, level.committed, level.incoming], [23, 20, 0, 0]);
    assert.deepEqual(level.unavailable, { damaged: 3, qualityControl: 0, safetyStock: 0, other: 0, total: 3 });
    const row = (await w.api("GET", `/inventory/adjustments?inventoryItemId=${v}&limit=1`)).body.adjustments[0];
    assert.deepEqual(
      [row.unavailableName, row.unavailableDelta, row.onHandDelta, row.actor, row.referenceDocumentUri, row.locationName, row.reason],
      ["damaged", 3, 0, "test owner", "gid://archway/Audit/7", "Warehouse", "damaged"],
    );
    const event = (await w.outbox("inventory_levels/update")).at(-1);
    assert.deepEqual([event.on_hand, event.available, event.unavailable], [23, 20, { damaged: 3, quality_control: 0, safety_stock: 0, other: 0, total: 3 }]);
    // naming on_hand reports the total in quantityAfterChange; the pool moves with it
    const total = await adjust("on_hand", 2);
    assert.equal(total.body.inventoryAdjustmentGroup.changes[0].quantityAfterChange, 25);
    assert.deepEqual(await state(), { pool: 22, damaged: 3, qc: 0, safety: 0, other: 0 });
    await adjust("on_hand", -2);
  });

  test("a bucket cannot go below zero, and a batch with one bad change changes nothing", async () => {
    const before = [await state(), await ledgerCount(), (await w.outbox("inventory_levels/update")).length];
    const low = await adjust("damaged", -4);
    assert.deepEqual([low.status, low.body.userErrors[0].code, low.body.userErrors[0].field], [409, "INVALID_QUANTITY_TOO_LOW", ["input", "changes", "0", "delta"]]);
    const batch = await w.api("POST", "/inventory/adjustments", { reason: "correction", name: "quality_control", changes: [
      { delta: 2, inventoryItemId: v, locationId: here() }, { delta: -1, inventoryItemId: v, locationId: annex }] });
    assert.equal(batch.status, 409);
    assert.deepEqual([await state(), await ledgerCount(), (await w.outbox("inventory_levels/update")).length], before);
  });

  test("moving available stock to damaged and back keeps the total, writes one ledger row per side and records who and why", async () => {
    const totalBefore = (await apiLevel()).onHand;
    const out = await w.api("POST", "/inventory/moves", {
      reason: "damaged", referenceDocumentUri: "gid://archway/Count/3",
      changes: [{ quantity: 4, from: side("available", here(), v, { ledgerDocumentUri: "gid://archway/Ledger/1" }), to: side("damaged") }],
    });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    const group = out.body.inventoryAdjustmentGroup;
    assert.deepEqual([group.reason, group.referenceDocumentUri, out.body.userErrors], ["damaged", "gid://archway/Count/3", []]);
    assert.deepEqual(group.changes.map((c: any) => [c.name, c.delta, c.quantityAfterChange]), [["available", -4, 16], ["damaged", 4, 7]]);
    assert.deepEqual(await state(), { pool: 16, damaged: 7, qc: 0, safety: 0, other: 0 });
    assert.equal((await apiLevel()).onHand, totalBefore);
    const rows = (await w.api("GET", `/inventory/adjustments?inventoryItemId=${v}&limit=2`)).body.adjustments;
    assert.deepEqual(rows.map((r: any) => [r.onHandDelta, r.unavailableName, r.unavailableDelta]).sort(), [[-4, null, null], [0, "damaged", 4]]);
    assert.ok(rows.every((r: any) => r.actor === "test owner" && r.referenceDocumentUri === "gid://archway/Count/3" && r.reason === "damaged"));
    const back = await move(7, "damaged", "available");
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.deepEqual(await state(), { pool: 23, damaged: 0, qc: 0, safety: 0, other: 0 });
    assert.equal((await apiLevel()).onHand, totalBefore);
    await adjust("on_hand", -3); // back to 20 in the pool for the tests below
  });

  test("moving from one bucket to another writes two ledger rows that sum to zero", async () => {
    await adjust("damaged", 5);
    const rows0 = await ledgerCount();
    const res = await move(2, "damaged", "quality_control");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.inventoryAdjustmentGroup.changes.map((c: any) => [c.name, c.delta, c.quantityAfterChange]), [["damaged", -2, 3], ["quality_control", 2, 2]]);
    assert.equal(await ledgerCount(), rows0 + 2);
    const pairs = (await w.t.pool.query(`select unavailable_name n, unavailable_delta d, on_hand_delta o from base.cm__inventory_adjustments order by created_at desc, id desc limit 2`)).rows;
    assert.deepEqual(pairs.map((r) => [r.n, r.d, r.o]).sort(), [["damaged", -2, 0], ["quality_control", 2, 0]]);
    assert.deepEqual(await state(), { pool: 20, damaged: 3, qc: 2, safety: 0, other: 0 });
    await move(3, "damaged", "safety_stock");
    await move(1, "quality_control", "other_unavailable");
    assert.deepEqual(await state(), { pool: 20, damaged: 0, qc: 1, safety: 3, other: 1 });
    assert.equal((await apiLevel()).onHand, 25);
  });

  test("a move that touches committed, reserved, incoming or on_hand, or crosses a location or an item, is refused with userErrors and changes nothing", async () => {
    const other = (await w.product("Scarf", "scarf", { priceMinor: 900, stock: 4 })).variants[0].id;
    const before = [await state(), await ledgerCount()];
    const refuse = async (changes: unknown[], status: number, code: string) => {
      const res = await w.api("POST", "/inventory/moves", { reason: "other", changes });
      assert.deepEqual([res.status, res.body.userErrors[0].code], [status, code], JSON.stringify(res.body));
      assert.ok(res.body.userErrors[0].message && res.body.userErrors[0].field);
    };
    for (const name of ["committed", "reserved", "incoming", "on_hand"]) {
      await refuse([{ quantity: 1, from: side(name), to: side("damaged") }], 400, "INVALID_NAME");
      await refuse([{ quantity: 1, from: side("available"), to: side(name) }], 400, "INVALID_NAME");
    }
    await refuse([{ quantity: 1, from: side("available"), to: side("damaged", annex) }], 400, "DIFFERENT_LOCATIONS");
    await refuse([{ quantity: 1, from: side("available"), to: side("damaged", here(), other) }], 400, "DIFFERENT_INVENTORY_ITEMS");
    await refuse([{ quantity: 1, from: side("damaged"), to: side("damaged") }], 400, "SAME_QUANTITY_NAME");
    await refuse([{ quantity: 1, from: side("quality_control", annex), to: side("damaged", annex) }], 409, "INVALID_QUANTITY_TOO_LOW");
    await refuse([{ quantity: 21, from: side("available"), to: side("damaged") }], 409, "INVALID_QUANTITY_TOO_LOW");
    assert.equal((await w.api("POST", "/inventory/moves", { reason: "other", changes: [{ quantity: 0, from: side("available"), to: side("damaged") }] })).status, 400);
    assert.equal((await w.api("POST", "/inventory/moves", { reason: "stolen_by_goblins", changes: [{ quantity: 1, from: side("available"), to: side("damaged") }] })).status, 400);
    // all or nothing: the first change is fine, the second is not
    const half = await w.api("POST", "/inventory/moves", { reason: "other", changes: [
      { quantity: 1, from: side("available"), to: side("damaged") }, { quantity: 1, from: side("committed"), to: side("damaged") }] });
    assert.equal(half.status, 400);
    assert.deepEqual([await state(), await ledgerCount()], before);
  });

  test("stock that is committed to an order cannot be moved to damaged", async () => {
    const mug = (await w.product("Mug", "mug", { priceMinor: 500, stock: 3 })).variants[0];
    const order = await w.buy([{ gid: mug.gid, quantity: 2 }]);
    await w.pay(order);
    const level = await w.level(mug.id);
    assert.equal(level.committed, 2);
    const refused = await w.api("POST", "/inventory/moves", { reason: "damaged", changes: [{ quantity: 2, from: side("available", here(), mug.id), to: side("damaged", here(), mug.id) }] });
    assert.deepEqual([refused.status, refused.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_LOW"]);
    const ok = await w.api("POST", "/inventory/moves", { reason: "damaged", changes: [{ quantity: 1, from: side("available", here(), mug.id), to: side("damaged", here(), mug.id) }] });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual([(await w.level(mug.id)).committed, (await w.level(mug.id)).damaged], [2, 1]);
  });

  test("a location that holds only damaged units cannot be deactivated, and the database refuses unavailable stock at an inactive one", async () => {
    const stash = await w.secondLocation("Stash");
    assert.equal((await adjust("damaged", 2, {}, stash)).status, 200);
    const level = await w.level(v, stash);
    assert.deepEqual([level.onHand, level.damaged], [0, 2]);
    const blocked = await w.api("POST", `/locations/${stash}/deactivate`, {});
    assert.deepEqual([blocked.status, blocked.body.userErrors[0].code], [409, "LOCATION_HAS_INVENTORY"]);
    assert.equal((await adjust("damaged", -2, {}, stash)).status, 200);
    assert.equal((await w.api("POST", `/locations/${stash}/deactivate`, {})).status, 200);
    await assert.rejects(w.t.pool.query("update base.cm__inventory_levels set quality_control = 1 where org_id = $1 and location_id = $2", [w.shop.orgId, stash]), /inactive/);
    // the same refusal through the API: the location is no longer active
    assert.equal((await adjust("damaged", 1, {}, stash)).status, 409);
  });

  test("a level that sells past zero can still be adjusted below zero, but a move never takes its pool under zero", async () => {
    const p = await w.api("POST", "/products", { title: "Backorder", handle: "backorder" });
    const made = await w.api("POST", `/products/${p.body.id}/variants`, { priceMinor: 100, inventoryPolicy: "continue" });
    const id = made.body.id as string;
    assert.equal((await adjust("available", 2, {}, here(), id)).status, 200);
    const down = await adjust("available", -5, {}, here(), id);
    assert.equal(down.status, 200, JSON.stringify(down.body));
    assert.equal((await w.level(id)).onHand, -3);
    const refused = await w.api("POST", "/inventory/moves", { reason: "damaged", changes: [{ quantity: 1, from: side("available", here(), id), to: side("damaged", here(), id) }] });
    assert.deepEqual([refused.status, refused.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_LOW"]);
    assert.equal((await w.level(id)).damaged, 0);
  });

  test("a move never takes units that orders hold, even where the level sells past zero", async () => {
    const p = await w.api("POST", "/products", { title: "Held", handle: "held" });
    const made = await w.api("POST", `/products/${p.body.id}/variants`, { priceMinor: 100, inventoryPolicy: "continue" });
    const id = made.body.id as string;
    assert.equal((await adjust("available", 5, {}, here(), id)).status, 200);
    await w.t.pool.query("update base.cm__inventory_levels set committed = 3 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, id, here()]);
    try {
      const refused = await w.api("POST", "/inventory/moves", { reason: "damaged", changes: [{ quantity: 4, from: side("available", here(), id), to: side("damaged", here(), id) }] });
      assert.deepEqual([refused.status, refused.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_LOW"]);
      const ok = await w.api("POST", "/inventory/moves", { reason: "damaged", changes: [{ quantity: 2, from: side("available", here(), id), to: side("damaged", here(), id) }] });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
    } finally {
      await w.t.pool.query("update base.cm__inventory_levels set committed = 0 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, id, here()]);
    }
  });

  test("the bucket invariant holds after all of it, and the checker names a bucket that no longer matches its ledger", async () => {
    const clean = await checkInvariants(w.t.pool);
    assert.equal(clean.length, 0, formatViolations(clean));
    const client = new pg.Client({ connectionString: w.t.url });
    await client.connect();
    try {
      await client.query("begin");
      await client.query("update base.cm__inventory_levels set damaged = damaged + 1 where variant_id = $1 and location_id = $2", [v, here()]);
      assert.ok((await checkInvariants(client)).some((x) => x.invariant === "bucket_equals_ledger"));
    } finally { await client.query("rollback"); await client.end(); }
  });

  test("the events stay valid against the catalogue", async () => {
    const events = await w.outbox("inventory_levels/update");
    assert.ok(events.length > 5);
    for (const e of events) assert.deepEqual(problems(EVENT_CATALOGUE["inventory_levels/update"].payload, e), []);
    assert.ok(EVENT_CATALOGUE["inventory_levels/update"].emittedBy.includes("cm.inventory.move"));
  });

  describe("GET /inventory/items", () => {
    let items: Record<string, { id: string; sku: string }>;
    const read = async (query = "") => {
      const res = await w.api("GET", `/inventory/items${query ? `?${query}` : ""}`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      return res.body as { items: any[]; pageInfo: { nextCursor: string | null } };
    };
    const names = (body: { items: any[] }) => body.items.map((i) => i.productTitle).sort();

    before(async () => {
      const make = async (title: string, handle: string, sku: string, stock: number, locationId: string = here()) => {
        const p = await w.api("POST", "/products", { title, handle });
        const made = await w.api("POST", `/products/${p.body.id}/variants`, { priceMinor: 1000, sku });
        assert.equal(made.status, 201, JSON.stringify(made.body));
        const id = made.body.id  as string;
        if (stock) assert.equal((await adjust("available", stock, {}, locationId, id)).status, 200);
        return { id, sku };
      };
      items = {
        lamp: await make("Brass Lamp", "brass-lamp", "LAMP-100", 8),
        vase: await make("Blue Vase", "blue-vase", "VASE-200", 2, annex),
        rug: await make("Wool Rug", "wool-rug", "RUG-300", 0),
      };
    });

    test("each item carries its levels, the unavailable states and totals across locations", async () => {
      await adjust("damaged", 2, {}, annex, items.lamp.id);
      await adjust("available", 3, {}, annex, items.lamp.id);
      const body = await read("q=lamp");
      assert.equal(body.items.length, 1);
      const lamp = body.items[0];
      assert.deepEqual([lamp.inventoryItemId, lamp.productTitle, lamp.sku, lamp.tracked, lamp.productId.length > 0], [items.lamp.id, "Brass Lamp", "LAMP-100", true, true]);
      assert.equal(lamp.levels.length, 2);
      const atAnnex = lamp.levels.find((l: any) => l.locationId === annex);
      assert.deepEqual([atAnnex.locationName, atAnnex.available, atAnnex.onHand, atAnnex.unavailable.damaged, atAnnex.unavailable.total], ["Annex", 3, 5, 2, 2]);
      assert.deepEqual([lamp.totals.available, lamp.totals.onHand, lamp.totals.unavailable.total, lamp.totals.unavailable.damaged], [11, 13, 2, 2]);
      await adjust("damaged", -2, {}, annex, items.lamp.id);
    });

    test("q matches the product title, the variant title and the sku; locationId keeps one level and drops items not stocked there", async () => {
      assert.deepEqual(names(await read("q=vase")), ["Blue Vase"]);
      assert.deepEqual(names(await read("q=RUG-3")), [], "the rug has no level yet");
      assert.deepEqual(names(await read("q=RUG-3&includeUnstocked=true")), ["Wool Rug"]);
      assert.deepEqual(names(await read("q=Default")).includes("Brass Lamp"), true, "the variant title");
      assert.deepEqual(names(await read("q=%25")), [], "a percent sign is text, not a wildcard");
      const atAnnex = await read(`locationId=${annex}`);
      assert.ok(atAnnex.items.every((i) => i.levels.length === 1 && i.levels[0].locationId === annex));
      assert.ok(names(atAnnex).includes("Blue Vase") && !names(atAnnex).includes("Wool Rug"));
      const withUnstocked = await read(`locationId=${annex}&includeUnstocked=true`);
      const rug = withUnstocked.items.find((i) => i.productTitle === "Wool Rug");
      assert.deepEqual([rug.levels, rug.totals.onHand], [[], 0]);
    });

    test("lowStock keeps items whose available is at or under their threshold; tracked filters on tracking", async () => {
      assert.equal((await w.api("PUT", `/variants/${items.vase.id}/low-stock-threshold`, { locationId: annex, lowStockThreshold: 2 })).status, 200);
      assert.equal((await w.api("PUT", `/variants/${items.lamp.id}/low-stock-threshold`, { locationId: here(), lowStockThreshold: 3 })).status, 200);
      assert.deepEqual(names(await read("lowStock=true")), ["Blue Vase"]);
      assert.deepEqual(names(await read(`lowStock=true&locationId=${here()}`)), [], "the vase's threshold is at the annex");
      const low = (await read("lowStock=true")).items[0].levels.find((l: any) => l.lowStockThreshold === 2);
      assert.deepEqual([low.available, low.lowStockThreshold], [2, 2]);
      const version = (await w.t.pool.query("select version from base.cm__variants where id = $1", [items.rug.id])).rows[0].version;
      assert.equal((await w.api("PATCH", `/variants/${items.rug.id}`, { inventoryTracked: false, expectedVersion: version })).status, 200);
      assert.ok(!names(await read("tracked=true")).includes("Wool Rug"));
      assert.deepEqual(names(await read("tracked=false&includeUnstocked=true")), ["Wool Rug"]);
    });

    test("an item with no level anywhere shows only with includeUnstocked; pages are cut by an id cursor", async () => {
      const bare = await w.api("POST", "/products", { title: "Bare Shelf", handle: "bare-shelf" });
      await w.api("POST", `/products/${bare.body.id}/variants`, { priceMinor: 100 });
      assert.ok(!names(await read()).includes("Bare Shelf"));
      assert.ok(names(await read("includeUnstocked=true")).includes("Bare Shelf"));
      const all = await read("includeUnstocked=true&limit=250");
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await read(`includeUnstocked=true&limit=2${cursor ? `&after=${cursor}` : ""}`);
        assert.ok(page.items.length <= 2);
        seen.push(...page.items.map((i) => i.inventoryItemId));
        cursor = page.pageInfo.nextCursor;
      } while (cursor);
      assert.deepEqual(seen, all.items.map((i) => i.inventoryItemId));
      assert.equal(new Set(seen).size, seen.length);
      assert.equal((await w.api("GET", "/inventory/items?limit=abc")).status, 400);
    });
  });

  test("the ledger read pages backwards with a cursor and names the location", async () => {
    const first = (await w.api("GET", `/inventory/adjustments?inventoryItemId=${v}&limit=3`)).body;
    assert.equal(first.adjustments.length, 3);
    assert.ok(first.pageInfo.nextCursor);
    const second = (await w.api("GET", `/inventory/adjustments?inventoryItemId=${v}&limit=3&before=${first.pageInfo.nextCursor}`)).body;
    const ids = [...first.adjustments, ...second.adjustments].map((a: any) => a.id);
    assert.equal(new Set(ids).size, 6);
    const all = (await w.api("GET", `/inventory/adjustments?inventoryItemId=${v}&limit=500`)).body.adjustments.map((a: any) => a.id);
    assert.deepEqual(ids, all.slice(0, 6));
    // `after` goes the other way: the rows newer than a cursor, still newest first
    const newer = (await w.api("GET", `/inventory/adjustments?inventoryItemId=${v}&limit=2&after=${all[4]}`)).body;
    assert.deepEqual(newer.adjustments.map((a: any) => a.id), [all[2], all[3]]);
    assert.equal(newer.pageInfo.nextCursor, all[2]);
    assert.equal((await w.api("GET", `/inventory/adjustments?inventoryItemId=${v}&limit=5&after=${all[4]}`)).body.pageInfo.nextCursor, null);
    const atAnnex = (await w.api("GET", `/inventory/adjustments?locationId=${annex}&limit=500`)).body.adjustments;
    assert.ok(atAnnex.length > 0 && atAnnex.every((a: any) => a.locationId === annex && a.locationName === "Annex"));
  });
});
