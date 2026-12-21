// "on hand" has Shopify's meaning everywhere (available + committed + unavailable). The older "Set on-hand stock" route and the
// product's variant grid write that total, and the admin reads show it: 13 entered with 3 damaged units leaves 10 sellable, never 13.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { setLogSink } from "../ops/log.ts";

describe("on hand is the total", () => {
  let w: World;
  let restoreLog: () => void;
  let hat: Awaited<ReturnType<World["product"]>>;
  let v: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("mq7b4oh");
    hat = await w.product("Hat", "hat", { priceMinor: 1500, sizes: { M: 20 } });
    v = hat.variants[0].id;
    const damaged = await w.api("POST", "/inventory/adjustments", { reason: "damaged", name: "damaged", changes: [{ delta: 3, inventoryItemId: v, locationId: w.shop.locationId }] });
    assert.equal(damaged.status, 200, JSON.stringify(damaged.body));
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  const apiLevel = async () => (await w.api("GET", `/inventory/levels?inventoryItemId=${v}&locationId=${w.shop.locationId}`)).body.inventoryLevels[0];
  const listed = async () => (await w.api("GET", "/inventory")).body.inventory.find((r: any) => r.variantId === v);
  const variantVersion = async () => Number((await w.t.pool.query("select version from base.cm__variants where id = $1", [v])).rows[0].version);

  test("Set on-hand stock: 13 with 3 damaged leaves 10 sellable, and every read says 13 on hand, 10 available", async () => {
    const set = await w.api("PUT", `/variants/${v}/stock`, { onHand: 13, reason: "correction", expectedVersion: await variantVersion() });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    assert.equal(set.body.onHand, 13);
    const l = await w.level(v);
    assert.deepEqual([l.onHand, l.damaged], [10, 3], "the sellable pool is 10, the damaged units stay");
    const level = await apiLevel();
    assert.deepEqual([level.onHand, level.available, level.unavailable.damaged], [13, 10, 3]);
    const row = await listed();
    assert.deepEqual([row.onHand, row.available], [13, 10], "the inventory list the form sits on shows the same total");
  });

  test("a count below the unavailable units is refused and changes nothing", async () => {
    const refused = await w.api("PUT", `/variants/${v}/stock`, { onHand: 2, reason: "correction", expectedVersion: await variantVersion() });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.deepEqual([(await w.level(v)).onHand, (await apiLevel()).onHand], [10, 13]);
  });

  test("the variant grid reads and writes the same total: saving what it shows changes nothing, 15 makes 12 sellable", async () => {
    const product = (await w.api("GET", `/products/${hat.productId}`)).body;
    const shown = (product.product ?? product).variants.find((x: any) => x.id === v).onHand;
    assert.equal(shown, 13, "the grid shows the total");
    const save = async (onHand: number) => {
      const p = (await w.api("GET", `/products/${hat.productId}`)).body;
      const res = await w.api("PUT", `/products/${hat.productId}/options`, {
        expectedVersion: (p.product ?? p).version, options: [{ name: "Size", values: ["M"] }],
        variants: [{ id: v, options: [{ name: "Size", value: "M" }], priceMinor: 1500, onHand }],
      });
      assert.equal(res.status, 200, JSON.stringify(res.body));
    };
    await save(shown);
    assert.equal((await w.level(v)).onHand, 10, "saving the grid unchanged keeps 10 sellable");
    await save(15);
    assert.deepEqual([(await w.level(v)).onHand, (await apiLevel()).onHand], [12, 15]);
  });
});
