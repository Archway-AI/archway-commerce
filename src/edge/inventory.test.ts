// Inventory edge cases a real store meets, through the real admin routes and the real checkout: stock held for a shopper, the floor under an
// adjustment, selling past zero, untracked items, stock at two places, and the ledger after a mixed run. Compare with Shopify's inventory
// quantities (available, committed) and inventory_policy.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { inventoryReservations, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";

describe("inventory edge cases", () => {
  let w: World;
  let restoreLog: () => void;
  let annex: string;
  let n = 0;

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("einv");
    annex = await w.secondLocation();
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  const adjust = (variantId: string, delta: number, locationId: string = w.shop.locationId) =>
    w.api("POST", "/inventory/adjustments", { reason: "correction", name: "available", changes: [{ delta, inventoryItemId: variantId, locationId }] });
  const versionOf = async (variantId: string) => (await w.t.db.select({ v: variants.version }).from(variants).where(eq(variants.id, variantId)))[0].v;
  /** A product with one variant; `extra` is merged into the variant's creation body (inventoryPolicy, inventoryTracked). */
  async function item(stock: number, extra: Record<string, unknown> = {}) {
    const handle = `einv-${++n}`;
    const made = await w.api("POST", "/products", { title: handle, handle });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const v = await w.api("POST", `/products/${made.body.id}/variants`, { priceMinor: 1000, ...extra });
    assert.equal(v.status, 201, JSON.stringify(v.body));
    const set = await w.api("PUT", `/variants/${v.body.id}/stock`, { onHand: stock, reason: "received", expectedVersion: v.body.version });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    return { id: v.body.id as string, gid: `gid://shopify/ProductVariant/${v.body.legacyId}` };
  }
  const reservedOf = async (variantId: string) => (await w.level(variantId)).reserved;
  const healthy = async () => { const violations = await checkInvariants(w.t.pool); assert.equal(violations.length, 0, formatViolations(violations)); };

  test("an adjustment or a count below what shoppers hold is refused, and what is free can still be taken", async () => {
    const v = await item(5);
    const buy = await w.buy([{ gid: v.gid, quantity: 3 }]);
    assert.ok(buy.checkoutId);
    assert.equal(await reservedOf(v.id), 3);

    const tooLow = await adjust(v.id, -3);
    assert.deepEqual([tooLow.status, tooLow.body.userErrors[0].code], [409, "INVALID_QUANTITY_TOO_LOW"]);
    assert.match(tooLow.body.userErrors[0].message, /3 reserved/);
    const count = await w.api("PUT", `/variants/${v.id}/stock`, { onHand: 2, reason: "correction", expectedVersion: await versionOf(v.id) });
    assert.equal(count.status, 409);
    assert.match(count.body.error, /3 reserved/);
    assert.equal((await w.level(v.id)).onHand, 5, "neither refusal changed the stock");

    assert.equal((await adjust(v.id, -2)).status, 200, "the two units nobody holds can go");
    assert.deepEqual([(await w.level(v.id)).onHand, (await w.level(v.id)).reserved], [3, 3]);
    await healthy();
  });

  test("on hand never goes negative: the adjustment, the count and the table itself refuse it", async () => {
    const v = await item(2);
    assert.equal((await adjust(v.id, -3)).status, 409);
    const count = await w.api("PUT", `/variants/${v.id}/stock`, { onHand: -1, reason: "correction", expectedVersion: await versionOf(v.id) });
    assert.equal(count.status, 400, JSON.stringify(count.body));
    await assert.rejects(w.t.pool.query("update base.cm__inventory_levels set on_hand = -1 where org_id = $1 and variant_id = $2", [w.shop.orgId, v.id]), /check/i);
    assert.equal((await w.level(v.id)).onHand, 2);
  });

  test("policy deny stops a sale at zero; policy continue sells past zero, and the stock goes below zero on the level", async () => {
    const deny = await item(1);
    const sold = await w.buy([{ gid: deny.gid, quantity: 3 }]);
    assert.equal(await reservedOf(deny.id), 1, "the cart is cut to the one unit in stock");
    assert.equal(sold.totalMinor, 1000 + 500);

    const keep = await item(1, { inventoryPolicy: "continue" });
    const over = await w.buy([{ gid: keep.gid, quantity: 4 }]);
    const level = await w.level(keep.id);
    assert.deepEqual([level.onHand, level.reserved, level.allowOversell], [1, 4, true]);
    assert.equal(over.totalMinor, 4000 + 500);
    await healthy();
  });

  test("changing a variant's policy to continue lets a level that already exists oversell, and back to deny stops it again", async () => {
    const patch = async (id: string, inventoryPolicy: string) => {
      const res = await w.api("PATCH", `/variants/${id}`, { inventoryPolicy, expectedVersion: await versionOf(id) });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    };
    const v = await item(1);
    await patch(v.id, "continue");
    const buy = await w.buy([{ gid: v.gid, quantity: 3 }]);
    assert.ok(buy.checkoutId);
    assert.equal(await reservedOf(v.id), 3, "sold past the one unit on hand");
    assert.equal((await w.level(v.id)).allowOversell, true);

    const other = await item(4, { inventoryPolicy: "continue" });
    assert.equal((await w.level(other.id)).allowOversell, true);
    await patch(other.id, "deny");
    assert.equal((await w.level(other.id)).allowOversell, false, "the level follows the variant");

    const refused = await w.api("PATCH", `/variants/${v.id}`, { inventoryPolicy: "deny", expectedVersion: await versionOf(v.id) });
    assert.equal(refused.status, 409, "a variant that is already sold below zero cannot go back to deny until stock covers it");
    assert.match(refused.body.error, /deny.*oversold.*zero or above/);
    assert.equal((await w.level(v.id)).allowOversell, true);
    await healthy();
  });

  test("an untracked variant holds nothing at checkout and cannot be adjusted", async () => {
    const made = await w.api("POST", "/products", { title: "Service", handle: "einv-service" });
    const v = await w.api("POST", `/products/${made.body.id}/variants`, { priceMinor: 2500, inventoryTracked: false });
    assert.equal(v.status, 201, JSON.stringify(v.body));
    const buy = await w.buy([{ gid: `gid://shopify/ProductVariant/${v.body.legacyId}`, quantity: 40 }]);
    assert.ok(buy.checkoutId);
    assert.equal((await w.t.db.select().from(inventoryReservations).where(and(eq(inventoryReservations.orgId, w.shop.orgId), eq(inventoryReservations.variantId, v.body.id)))).length, 0);
    const res = await adjust(v.body.id, 5);
    assert.deepEqual([res.status, res.body.userErrors[0].code], [409, "ITEM_NOT_STOCKED_AT_LOCATION"]);
    await healthy();
  });

  test("a sale larger than the first place holds is served from the second place, one reservation each", async () => {
    const v = await item(2);
    assert.equal((await adjust(v.id, 3, annex)).status, 200);
    const buy = await w.buy([{ gid: v.gid, quantity: 4 }]);
    const rows = await w.t.db.select().from(inventoryReservations).where(and(eq(inventoryReservations.orgId, w.shop.orgId), eq(inventoryReservations.checkoutId, buy.checkoutId as `${string}-${string}-${string}-${string}-${string}`)));
    assert.deepEqual(rows.map((r) => [r.locationId === w.shop.locationId ? "warehouse" : "annex", r.quantity]).sort(), [["annex", 2], ["warehouse", 2]]);
    assert.deepEqual([(await w.level(v.id)).reserved, (await w.level(v.id, annex)).reserved], [2, 2]);
    await healthy();
  });

  test("two adjustments that together would take more than is free: one wins, one is refused, the level is never below zero", async () => {
    const v = await item(5);
    const results = await Promise.all([adjust(v.id, -4), adjust(v.id, -4), adjust(v.id, -4)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409]);
    assert.equal((await w.level(v.id)).onHand, 1);
    const log = await w.api("GET", `/inventory/adjustments?inventoryItemId=${v.id}&limit=50`);
    assert.equal(log.body.adjustments.filter((a: any) => a.reason === "correction").length, 1, "one ledger row for the one change that happened");
    await healthy();
  });

  test("an adjustment racing a checkout for the same units: the stock is taken once", async () => {
    const v = await item(4);
    const [take, buy] = await Promise.allSettled([adjust(v.id, -4), w.buy([{ gid: v.gid, quantity: 4 }])]);
    assert.equal(take.status, "fulfilled");
    const level = await w.level(v.id);
    const adjusted = take.status === "fulfilled" && take.value.status === 200;
    const held = buy.status === "fulfilled" && level.reserved === 4;
    assert.ok(!(adjusted && held), `both took the same four units: ${JSON.stringify(level)}`);
    assert.ok(level.onHand - level.committed - level.reserved >= 0, JSON.stringify(level));
    await healthy();
  });

  test("a mixed run (sale, payment, shipment, return of stock, cancel, adjustments, a transfer) leaves the ledger and every invariant intact", async () => {
    const v = await item(20);
    const a = await w.buy([{ gid: v.gid, quantity: 4 }]);
    await w.pay(a);
    const b = await w.buy([{ gid: v.gid, quantity: 2 }]);
    await w.pay(b);
    const numbers = (await w.t.pool.query("select number from base.cm__orders where org_id = $1 order by number desc limit 2", [w.shop.orgId])).rows.map((r) => r.number);
    const [bNumber, aNumber] = numbers;
    assert.equal((await w.api("POST", `/orders/${aNumber}/fulfillments`, {})).status, 201);
    assert.equal((await w.api("POST", `/orders/${bNumber}/cancel`, { reason: "customer", restock: true, by: "edge" })).status, 200);
    assert.equal((await adjust(v.id, -3)).status, 200);
    const transfer = await w.api("POST", "/inventory/transfers", { originLocationId: w.shop.locationId, destinationLocationId: annex, lineItems: [{ inventoryItemId: v.id, quantity: 5 }] });
    assert.equal((await w.api("POST", `/inventory/transfers/${transfer.body.inventoryTransfer.id}/ship`, {})).status, 200);
    assert.equal((await w.api("POST", `/inventory/transfers/${transfer.body.inventoryTransfer.id}/receive`, {})).status, 200);
    const level = await w.level(v.id);
    const there = await w.level(v.id, annex);
    assert.deepEqual([level.onHand, level.committed, there.onHand], [20 - 4 - 3 - 5, 0, 5], "the shipped four left, the cancelled two came back, three were taken, five moved");
    await healthy();
  });
});
