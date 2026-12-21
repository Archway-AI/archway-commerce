// db/0514 gives every fulfilment that exists the empty stock record, once: a replay keeps what the code has written since, and a null record made after the migration stays null so the
// invariant can judge it. Real Postgres.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

const MIGRATION = readFileSync(new URL("../../db/0514_fulfillment_stock_variants.sql", import.meta.url), "utf8");

describe("migration 0514, the fulfilment stock record", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("fstockmig"); });
  after(async () => { await w.done(); });
  const record = async (id: string) => (await w.t.pool.query("select stock_variant_ids as r from base.cm__fulfillments where id = $1", [id])).rows[0].r as string[] | null;

  test("a database from before the column: its fulfilments get the empty record; a replay leaves a later null alone, and a lane database's older nulls are filled", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const id = made.fulfillment.id as string;
    assert.deepEqual(await record(id), [w.shop.B.id], "the code records the variant it took");
    // The database as it was before the migration: no column.
    await w.t.pool.query("alter table base.cm__fulfillments drop column stock_variant_ids");
    await w.t.pool.query(MIGRATION);
    assert.deepEqual(await record(id), [], "a fulfilment that existed gets the empty record");
    // Made after the migration by code that did not record: null, and a replay keeps it null.
    await w.t.pool.query("update base.cm__fulfillments set stock_variant_ids = null where id = $1", [id]);
    await w.t.pool.query(MIGRATION);
    assert.equal(await record(id), null, "a replay does not hide a later fulfilment");
    // A lane database that ran the first version of the file: the column exists, its rows from before the cutoff are null.
    await w.t.pool.query("update base.cm__fulfillments set created_at = timestamptz '2026-12-01 00:00:00+00' where id = $1", [id]);
    await w.t.pool.query(MIGRATION);
    assert.deepEqual(await record(id), [], "an older null row is filled");
  });
});
