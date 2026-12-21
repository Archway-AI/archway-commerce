// LEDGER2A4 part B through the database: tax-inclusive shipping (shipping.incl). A tax-included order's shipping is booked as lines are:
// amount is the gross price, the tax inside it is included_tax_minor, so the net (amount - incl) is what src/orders stores as shipping_minor
// and the tax what it stores as shipping_tax_minor. Shopify order #1009 (dev store, taxesIncluded): shipping 12.00 = 10.00 net + 2.00 VAT.
// Every refund is planned, booked, and the order ends with no credit, no tax left on credit and no SQL rule row (db/0723).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { testDatabase } from "../checkout/test-support.ts";
import { append, readEntries, type Sql } from "./append.ts";
import { derive, newOrder, type Command, type Entry } from "./ledger.ts";
import { insertOrder, mapCommand, Names, ruleRows } from "./ledger-test-support.ts";

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
const st = (ref: string, amount: bigint) => ({ tender: "stripe", ref, amount });

async function inTx<T>(pool: pg.Pool, run: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("begin");
    const out = await run(tx);
    await tx.query("commit");
    return out;
  } catch (error) {
    await tx.query("rollback");
    throw error;
  } finally {
    tx.release();
  }
}

describe("tax-inclusive shipping through the database (LEDGER2A4, Shopify #1009)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_shipping_incl"); });
  after(async () => { await t?.drop(); });

  async function order(currency = "EUR", lines = ["A", "B"]) {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines, currency, taxesIncluded: true });
    const names = new Names(lineIds);
    const run = async (cmd: Command) => {
      const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
      assert.ok(!("refused" in r), `${cmd.key}: ${json(r)}`);
      return r.entries as Entry[];
    };
    const entries = () => readEntries(t.pool as unknown as Sql, orgId, orderId);
    // A refund planned and its Stripe legs booked. Returns the shipping lowering [gross, included tax] and the booked cells per target.
    const refund = async (key: string, cmd: Partial<Command>, legs: { tender: string; ref: string; amount: bigint }[]) => {
      const planned = await run({ type: "refund", key, refundId: key, G: 0n, legs, ...cmd } as Command);
      for (const ref of new Set(legs.map((l) => l.ref))) await run({ type: "book_refund", key: `${key}:${ref}`, scope: planned[0].group_seq, ref, refundId: key });
      const lowering = planned.find((e) => e.kind === "units_refunded" && e.target === "shipping");
      const booked = (await entries()).filter((e) => e.kind === "refund" && e.source_id === names.id(key));
      for (const e of booked) assert.equal(e.tax_minor, 0n, "a tax-inclusive refund cell carries included tax only");
      const by: Record<string, bigint[]> = {};
      for (const e of booked) { const k = e.line_id ? names.name(e.line_id) : e.target; const v = (by[k] ??= [0n, 0n]); v[0] -= e.amount_minor; v[1] -= e.included_tax_minor; }
      return { lowering: lowering ? [-lowering.amount_minor, -lowering.included_tax_minor] : null, booked: by };
    };
    const end = async () => {
      const d = derive(newOrder(orderId, { taxesIncluded: true }).header, await entries());
      assert.deepEqual([d.credit, d.taxOnCredit, d.refundable], [0n, 0n, 0n], "nothing left on the order");
      const L = d.lines.shipping;
      if (L) assert.deepEqual([L.out, L.outIncl, L.outTax], [L.collected, L.collectedIncl, 0n], "shipping paid out exactly, tax included");
      assert.deepEqual((await ruleRows(t.pool, orgId, orderId)).filter((r) => !r.rule.startsWith("P1")), [], "no SQL rule row");
      return d;
    };
    return { run, refund, entries, end, names };
  }

  test("#1009's shipping books 1200 gross with 200 included: net 1000 and tax 200 as src/orders stores them; a full refund returns both", async () => {
    const o = await order();
    const [, ship] = await o.run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 2400n, incl: 400n }], shipping: { amount: 1200n, incl: 200n } });
    assert.deepEqual([ship.target, ship.amount_minor, ship.tax_minor, ship.included_tax_minor, ship.amount_minor - ship.included_tax_minor], ["shipping", 1200n, 0n, 200n, 1000n]);
    await o.run({ type: "pay", key: "pay", ref: "pi_1", amount: 3600n, tax: 600n, taxOwner: "stripe_kept" });
    const r = await o.refund("r1", { lines: [{ line: "A", qty: 1n }], shippingRefund: { amount: 1200n } }, [st("pi_1", 3600n)]);
    assert.deepEqual(r.lowering, [1200n, 200n]);
    assert.deepEqual(r.booked, { A: [2400n, 400n], shipping: [1200n, 200n] });
    const d = await o.end();
    assert.deepEqual([d.stripeTax, d.cashTax], [0n, 0n], "the Stripe-kept charge's tax is lowered with the refund");
  });

  test("partial shipping refund in two steps with odd cents: 333 then 868 of 1201 (201 included) return exactly 201", async () => {
    const o = await order();
    await o.run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 999n, incl: 166n }], shipping: { amount: 1201n, incl: 201n } });
    await o.run({ type: "pay", key: "pay", ref: "pi_1", amount: 2200n, tax: 367n });
    const a = await o.refund("r1", { shippingRefund: { amount: 333n } }, [st("pi_1", 333n)]);
    const b = await o.refund("r2", { shippingRefund: { amount: 868n } }, [st("pi_1", 868n)]);
    assert.deepEqual([a.lowering, b.lowering], [[333n, 56n], [868n, 145n]]);
    assert.deepEqual([a.booked.shipping, b.booked.shipping], [[333n, 56n], [868n, 145n]]);
    await o.refund("r3", { lines: [{ line: "A", qty: 1n }] }, [st("pi_1", 999n)]);
    await o.end();
  });

  for (const shippingFirst of [false, true]) {
    test(`an item and shipping in one engine tax bucket, refunded ${shippingFirst ? "shipping first" : "item first"}: each returns its own included tax`, async () => {
      const o = await order();
      await o.run({ type: "place", key: "place", lines: [{ line: "A", qty: 2n, amount: 2400n, incl: 400n }], shipping: { amount: 1200n, incl: 200n } });
      await o.run({ type: "pay", key: "pay", ref: "pi_1", amount: 3600n, tax: 600n, taxOwner: "engine", taxTxn: "tx_1" });
      await o.run({ type: "tax", key: "t1", facts: [{ owner: "engine", txn: "tx_1", ref: "A", amount: 2400n, tax: 400n, id: "fA" }, { owner: "engine", txn: "tx_1", ref: "shipping", amount: 1200n, tax: 200n, id: "fs" }] });
      const steps: [Partial<Command>, bigint, string, bigint[]][] = [
        [{ lines: [{ line: "A", qty: 1n }] }, 1200n, "A", [1200n, 200n]],
        [{ shippingRefund: { amount: 1200n } }, 1200n, "shipping", [1200n, 200n]],
        [{ lines: [{ line: "A", qty: 1n }] }, 1200n, "A", [1200n, 200n]],
      ];
      for (const [i, [ask, cash, key, cell]] of (shippingFirst ? [steps[1], steps[0], steps[2]] : steps).entries()) {
        const r = await o.refund(`r${i}`, ask, [st("pi_1", cash)]);
        assert.deepEqual(r.booked, { [key]: cell });
        await o.run({ type: "tax", key: `rev${i}`, facts: [{ owner: "engine", txn: "tx_1", ref: key, amount: -cell[0], tax: -cell[1], id: `rev${i}` }] });
      }
      const d = await o.end();
      assert.deepEqual([d.stripeTax, d.cashTax], [0n, 0n]);
    });
  }

  test("JPY (no decimals): shipping 1100 with 100 included, refunded 333 then 767", async () => {
    const o = await order("JPY");
    await o.run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 5500n, incl: 500n }], shipping: { amount: 1100n, incl: 100n } });
    await o.run({ type: "pay", key: "pay", ref: "pi_1", amount: 6600n, tax: 600n });
    const a = await o.refund("r1", { shippingRefund: { amount: 333n } }, [st("pi_1", 333n)]);
    const b = await o.refund("r2", { lines: [{ line: "A", qty: 1n }], shippingRefund: { amount: 767n } }, [st("pi_1", 6267n)]);
    assert.deepEqual([a.lowering, b.lowering], [[333n, 30n], [767n, 70n]]);
    assert.deepEqual(b.booked, { A: [5500n, 500n], shipping: [767n, 70n] });
    await o.end();
  });

  test("a three-decimal currency (BHD, 10% VAT): shipping 2.750 with 0.250 included, refunded 1.001 then 1.749", async () => {
    const o = await order("BHD");
    await o.run({ type: "place", key: "place", lines: [{ line: "A", qty: 3n, amount: 10001n, incl: 909n }], shipping: { amount: 2750n, incl: 250n } });
    await o.run({ type: "pay", key: "pay", ref: "pi_1", amount: 12751n, tax: 1159n });
    const a = await o.refund("r1", { shippingRefund: { amount: 1001n } }, [st("pi_1", 1001n)]);
    const b = await o.refund("r2", { shippingRefund: { amount: 1749n } }, [st("pi_1", 1749n)]);
    assert.deepEqual([a.lowering, b.lowering], [[1001n, 91n], [1749n, 159n]]);
    const c = await o.refund("r3", { lines: [{ line: "A", qty: 3n }] }, [st("pi_1", 10001n)]);
    assert.deepEqual(c.booked, { A: [10001n, 909n] });
    await o.end();
  });

  test("discount-covered shipping: 12.00 shipping fully discounted books nothing on shipping; half covered books 6.00 with 1.00 included", async () => {
    const free = await order();
    await free.run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 2400n, incl: 400n }] });
    await free.run({ type: "pay", key: "pay", ref: "pi_1", amount: 2400n, tax: 400n });
    await free.refund("r1", { lines: [{ line: "A", qty: 1n }] }, [st("pi_1", 2400n)]);
    assert.equal(derive(newOrder("x", { taxesIncluded: true }).header, await free.entries()).lines.shipping, undefined);
    await free.end();
    const half = await order();
    await half.run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 2400n, incl: 400n }], shipping: { amount: 600n, incl: 100n } });
    await half.run({ type: "pay", key: "pay", ref: "pi_1", amount: 3000n, tax: 500n });
    const r = await half.refund("r1", { lines: [{ line: "A", qty: 1n }], shippingRefund: { amount: 600n } }, [st("pi_1", 3000n)]);
    assert.deepEqual(r.booked, { A: [2400n, 400n], shipping: [600n, 100n] });
    await half.end();
  });

  test("after an edit raises shipping by 6.00 (1.00 included) and the order is cancelled, refunding everything returns 1800 with 300 included", async () => {
    const o = await order();
    await o.run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 2400n, incl: 400n }], shipping: { amount: 1200n, incl: 200n } });
    await o.run({ type: "pay", key: "pay", ref: "pi_1", amount: 3600n, tax: 600n });
    const [edit] = await o.run({ type: "edit", key: "e1", editId: "e1", changes: [{ line: "shipping", amount: 600n, incl: 100n }] });
    assert.deepEqual([edit.target, edit.amount_minor, edit.tax_minor, edit.included_tax_minor], ["shipping", 600n, 0n, 100n]);
    await o.run({ type: "pay", key: "pay2", ref: "pi_2", amount: 600n, tax: 100n });
    await o.run({ type: "cancel", key: "cancel" });
    const a = await o.refund("r1", { shippingRefund: { amount: 1000n } }, [st("pi_2", 600n), st("pi_1", 400n)]);
    const b = await o.refund("r2", { lines: [{ line: "A", qty: 1n }], shippingRefund: { amount: 800n } }, [st("pi_1", 3200n)]);
    assert.deepEqual([a.lowering, b.lowering], [[1000n, 167n], [800n, 133n]]);
    await o.end();
  });

  test("a received return of A refunds A's included tax; shipping, not returnable, is refunded on its own", async () => {
    const o = await order();
    await o.run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 2400n, incl: 400n }], shipping: { amount: 1200n, incl: 200n } });
    await o.run({ type: "pay", key: "pay", ref: "pi_1", amount: 3600n, tax: 600n });
    await o.run({ type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "A", qty: 1n }] });
    const a = await o.refund("r1", { lines: [{ line: "A", qty: 1n }], returnId: "ret1", gen: 0 }, [st("pi_1", 2400n)]);
    const b = await o.refund("r2", { shippingRefund: { amount: 1200n } }, [st("pi_1", 1200n)]);
    assert.deepEqual([a.booked, b.booked], [{ A: [2400n, 400n] }, { shipping: [1200n, 200n] }]);
    await o.end();
  });
});
