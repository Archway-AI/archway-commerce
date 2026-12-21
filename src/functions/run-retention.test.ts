// Shopify keeps function runs for 30 days (https://shopify.dev/docs/apps/build/functions/monitoring-and-errors). Writing a function's
// runs drops that function's runs older than that, so a function run on every cart read does not grow its history without end.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { recordFunctionRuns, type PendingFunctionRun } from "./apply.ts";
import { installFunction } from "./store.ts";

const DAY = 24 * 60 * 60 * 1000;

test("writing a function's runs drops its runs older than 30 days and keeps the rest", async (t) => {
  const db = await testDatabase("fnruns");
  t.after(() => db.drop());
  const { orgId } = await seedShop(db.db);
  const fn = (handle: string) => withTx(db.db, (tx) => installFunction(tx, orgId, {
    handle, title: handle, apiType: "discounts", apiVersion: "2026-10", target: "cart.lines.discounts.generate.run", exportName: "_start",
    inputQuery: "query { cart { lines { id } } }", wasmBytes: Buffer.from([0]), wasmSha256: "0".repeat(64), wasmSizeBytes: 1,
    discountClasses: ["PRODUCT"], combinesWith: { productDiscounts: false, orderDiscounts: false, shippingDiscounts: false }, configuration: null,
  }));
  const ran = await fn("ran");
  const idle = await fn("idle");
  const at = async (functionId: string, ageDays: number) => {
    const id = randomUUIDv7();
    await db.pool.query(`insert into base.cm__function_runs (org_id, id, function_id, target, status, fuel_limit, input_json, created_at)
      values ($1, $2, $3, 'cart.lines.discounts.generate.run', 'failure', 1, '{"cart":{}}', now() - make_interval(secs => $4))`, [orgId, id, functionId, ageDays * DAY / 1000]);
    return id;
  };
  const old = await at(ran.id, 31);
  const recent = await at(ran.id, 29);
  const idleOld = await at(idle.id, 31);

  const run: PendingFunctionRun = {
    orgId, functionId: ran.id, target: "cart.lines.discounts.generate.run", status: "success", errorCode: null, errorMessage: null,
    fuelUsed: 1n, fuelLimit: 1n, memoryBytes: 0n, durationMs: 0, inputJson: null, outputJson: null, logs: "", cartId: null,
  };
  await recordFunctionRuns(db.db, [run]);

  const { rows } = await db.pool.query<{ id: string }>("select id from base.cm__function_runs where org_id = $1", [orgId]);
  const ids = new Set(rows.map((r) => r.id));
  assert.equal(ids.has(old), false, "a run 31 days old of the function that ran is dropped");
  assert.equal(ids.has(recent), true, "a run 29 days old is kept");
  assert.equal(ids.has(idleOld), true, "another function's runs wait for that function's next write");
  assert.equal(ids.size, 3);
});
