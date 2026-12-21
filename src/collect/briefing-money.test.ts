import assert from "node:assert/strict";
import { test } from "node:test";
import { world, type World } from "../bundles/test-support.ts";

async function money(w: World, from: string, to: string) {
  const res = await w.api("GET", `/metrics?from=${from}&to=${to}`);
  assert.equal(res.status, 200);
  const { currency, orders, revenueMinor, refunds, refundedMinor } = res.body.operations;
  return { currency, orders, revenueMinor, refunds, refundedMinor };
}

test("a successful refund stays in its original briefing window after cancellation", async (t) => {
  const w = await world("briefing_cancel");
  t.after(() => w.t.drop());
  const intent = await w.pay(await w.buy([{ gid: w.shop.A.gid, quantity: 1 }]));
  await w.refund(intent, 500);
  const org = [w.shop.orgId];
  await w.t.pool.query("update base.cm__orders set placed_at = '2026-12-01' where org_id = $1", org);
  await w.t.pool.query("update base.cm__refunds set created_at = '2026-12-02' where org_id = $1", org);

  const refund = { currency: "CAD", orders: 0, revenueMinor: "-500", refunds: 1, refundedMinor: "500" };
  assert.deepEqual(await money(w, "2026-12-02", "2026-12-03"), refund);
  await w.t.pool.query("update base.cm__orders set status = 'cancelled' where org_id = $1", org);
  assert.deepEqual(await money(w, "2026-12-02", "2026-12-03"), refund);
});

test("the briefing books a foreign sale and partial refund in frozen shop money", async (t) => {
  const w = await world("briefing_fx");
  t.after(() => w.t.drop());
  const product = await w.product("Mug", "mug", { priceMinor: 2879, stock: 1 });
  const intent = await w.pay(await w.buy([{ gid: product.variants[0].gid, quantity: 1 }]));
  await w.refund(intent, 136);

  // The Markets migration provides these snapshot fields in the combined schema.
  await w.t.pool.query(`alter table base.cm__orders
    add column if not exists shop_currency char(3),
    add column if not exists shop_subtotal_minor bigint,
    add column if not exists shop_discount_minor bigint,
    add column if not exists shop_shipping_minor bigint,
    add column if not exists shop_tax_minor bigint,
    add column if not exists shop_total_minor bigint`);
  const org = [w.shop.orgId];
  await w.t.pool.query("update base.cm__shops set currency = 'USD' where org_id = $1", org);
  await w.t.pool.query(`update base.cm__orders set placed_at = '2026-12-01',
    shop_currency = 'USD', shop_subtotal_minor = 2117, shop_shipping_minor = 368,
    shop_discount_minor = 0, shop_tax_minor = 0, shop_total_minor = 2485 where org_id = $1`, org);
  await w.t.pool.query("update base.cm__refunds set created_at = '2026-12-02' where org_id = $1", org);

  const sale = await money(w, "2026-12-01", "2026-12-02");
  const refund = await money(w, "2026-12-02", "2026-12-03");
  assert.deepEqual([sale, refund], [
    { currency: "USD", orders: 1, revenueMinor: "2485", refunds: 0, refundedMinor: "0" },
    { currency: "USD", orders: 0, revenueMinor: "-100", refunds: 1, refundedMinor: "100" },
  ]);
});
