// Channel and discount reports convert sales to shop currency. CSV exports must prevent spreadsheet formulas.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN } from "../orders/test-support.ts";
import { parseCsv, parseCsvRecords, toCsv } from "../importer/csv.ts";
import { cartIn, marketWorld, pay, startCheckout } from "../markets/test-support.ts";
import type { MarketWorld } from "../markets/test-support.ts";

type Json = Record<string, any>;
const FORMULA = `=HYPERLINK("http://evil.example","open")`;

describe("reports", () => {
  let w: MarketWorld;
  const q = "from=2026-11-10&to=2026-11-10&interval=total&timezone=UTC";
  before(async () => {
    w = await marketWorld("mq7b4rep");
    await w.ok("POST", "/discounts", { kind: "percentage", code: "TENOFF", percentOff: 10 }, 201);
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.B, quantity: 2 }], ["TENOFF"]))).checkout, 9401);
    assert.equal(order.currency, "CAD");
    assert.ok(order.shopTotalMinor !== null && order.shopTotalMinor !== order.totalMinor, "a market order with its own shop amount");
    assert.ok(order.discountMinor > 0n, "the code applied");
    // The shopper's cart attribute names the channel (agent_channel); a hostile one is a formula.
    await w.t.pool.query("update base.cm__orders set placed_at = '2026-11-10T12:00:00Z', attributes = $3::jsonb where org_id = $1 and id = $2",
      [w.shop.orgId, order.id, JSON.stringify([{ key: "agent_channel", value: FORMULA }])]);
    assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 700, reason: "other" })).status, 201);
    await w.t.pool.query("update base.cm__refunds set created_at = '2026-11-10T13:00:00Z' where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
  });
  after(async () => { await w.done(); });

  const get = async (path: string) => (await w.ok("GET", path, undefined)) as Json;
  const text = async (path: string) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.equal(res.status, 200);
    return res.text();
  };

  test("P2-8: sales by channel adds up to sales over time in the shop's currency", async () => {
    const sot = (await get(`/reports/sales-over-time?${q}`)).totals;
    const channel = (await get(`/reports/sales-by-channel?${q}`)).totals;
    assert.ok(sot.gross_sales > 0 && sot.returns > 0);
    for (const key of ["orders", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"]) assert.equal(channel[key], sot[key], key);
  });

  test("P2-8: sales by discount gives the code the order's shop-currency gross, discount and returns", async () => {
    const sot = (await get(`/reports/sales-over-time?${q}`)).totals;
    const report = await get(`/reports/sales-by-discount?${q}`);
    const row = report.rows.find((r: Json) => r.code === "TENOFF");
    assert.ok(row, "the code has a row");
    for (const key of ["gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"]) {
      assert.equal(row[key], sot[key], key);
      assert.equal(report.totals[key], sot[key], `totals ${key}`);
    }
  });

  test("P2-9: the shopper's formula reaches the channel CSV as text, not as a formula", async () => {
    const csv = await text(`/reports/sales-by-channel.csv?${q}`);
    const cells = parseCsv(csv).flat();
    assert.ok(cells.includes(`'${FORMULA}`), "the channel name is kept, behind an apostrophe");
    for (const cell of cells) assert.doesNotMatch(cell, /^[=+@\t\r]|^-(?!\d+(\.\d+)?$)/, `cell starts a formula: ${cell}`);
  });

  test("P2-9: the CSV writer neutralises every formula start and the reader takes the apostrophe off again", () => {
    const values = ["=1+1", "+cmd|' /C calc'!A0", "-2+3", "@SUM(A1)", "\tx", "\rx", "+1 555 0100", "plain", "-12.50", "+5", "12"];
    const csv = toCsv(["v"], [...values.map((v) => [v]), [-7], [0]]);
    const raw = parseCsv(csv).slice(1).map((r) => r[0]);
    assert.deepEqual(raw.slice(0, 7), values.slice(0, 7).map((v) => `'${v}`), "each formula start is prefixed");
    assert.deepEqual(raw.slice(7), ["plain", "-12.50", "+5", "12", "-7", "0"], "plain numbers and text are unchanged");
    assert.deepEqual(parseCsvRecords(csv).records.map((r) => r.v), [...values, "-7", "0"], "an import of our own export reads the original values");
  });
});
