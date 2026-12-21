// A shop may have at most 25 discount functions enabled: Shopify's cap of 25 active automatic discounts, app discounts included
// (https://help.shopify.com/en/manual/discounts/discount-combinations, recorded in docs/edge-cases.md PRICE-03).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { installFunction, setFunctionEnabled } from "./store.ts";

describe("enabled discount functions per shop", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("fnlimit"); });
  after(async () => { await t.drop(); });

  test("the 26th enabled discount function is refused until one is disabled", async () => {
    const { orgId } = await seedShop(t.db);
    const installed: { id: string; version: number }[] = [];
    for (let i = 0; i < 26; i++) {
      installed.push(await withTx(t.db, (tx) => installFunction(tx, orgId, {
        handle: `fn-${i}`, title: `Function ${i}`, apiType: "discounts", apiVersion: "2026-10", target: "cart.lines.discounts.generate.run",
        exportName: "_start", inputQuery: "query { cart { lines { id } } }", wasmBytes: Buffer.from([0]), wasmSha256: "0".repeat(64), wasmSizeBytes: 1,
        discountClasses: ["PRODUCT"], combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false }, configuration: null,
      })));
    }
    const enable = (fn: { id: string; version: number }) => withTx(t.db, (tx) => setFunctionEnabled(tx, orgId, fn.id, fn.version, true));
    const enabled: { id: string; version: number; enabled: boolean }[] = [];
    for (const fn of installed.slice(0, 25)) enabled.push(await enable(fn));
    assert.equal(enabled.filter((fn) => fn.enabled).length, 25);

    await assert.rejects(enable(installed[25]), (error: unknown) => {
      assert.ok(error instanceof WriteError);
      assert.equal(error.status, 400);
      assert.equal(error.userErrors?.[0]?.code, "MAXIMUM_EXCEEDED");
      return true;
    });

    await withTx(t.db, (tx) => setFunctionEnabled(tx, orgId, enabled[0].id, enabled[0].version, false));
    assert.equal((await enable(installed[25])).enabled, true);
  });
});
