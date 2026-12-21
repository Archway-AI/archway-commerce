// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// db/0719 books the exchange charges that succeeded before it.
//   * It added them to captured_minor and left financial_status, so an order refunded in full and then paid a balance stayed "refunded"
//     (financial_status_matches_money failed). It now sets the status from the money, as bookExchangeCharge does.
//   * It held ACCESS EXCLUSIVE on cm__orders for the whole backfill (4.3 s at 100k orders). The column is now added on its own (a
//     catalog change: a constant default, no CHECK scanning the table under that lock), the CHECK is added NOT VALID and validated after, and the
//     backfill runs in keyset batches that each commit, outside one transaction (as db/0597 does). What each batch adds to an order is what that
//     batch booked (the sales it inserted), so a batch run twice, or a charge the code already booked, adds nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { isNoTransaction, runMigrationFile, splitStatements } from "../db/migration-sql.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const FILE = readFileSync(new URL("../../db/0719_order_exchange_paid.sql", import.meta.url), "utf8");

describe("db/0719's backfill", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f4m0719"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** B (10.00) shipped and returned for A (20.00): the exchange owes 10.00, paid by a link. Before 0719 the paid charge was only marked succeeded. */
  async function chargedBefore0719(refundFirst: boolean) {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "COLOR" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 1 }],
    }, 201)).return as Json;
    if (refundFirst) await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: Number(order.capturedMinor), reason: "other" }, 201);
    const settled = await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201);
    await w.t.pool.query("update base.cm__return_settlements set status = 'succeeded' where org_id = $1 and id = $2", [w.shop.orgId, settled.settlement.id]);
    return order;
  }

  test("runs outside one transaction: the column alone under the table lock, the CHECK validated after, the backfill in batches that commit", () => {
    assert.ok(isNoTransaction(FILE), "the file runs a statement at a time");
    const statements = splitStatements(FILE).map((s) => s.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").trim());
    const alters = statements.filter((s) => /ALTER TABLE base\.cm__orders/i.test(s));
    const add = alters.find((s) => /ADD COLUMN/i.test(s));
    assert.ok(add && !/CHECK/i.test(add), `the column is added with no CHECK in the same statement: ${add}`);
    assert.ok(alters.some((s) => /ADD CONSTRAINT[\s\S]*NOT VALID/i.test(s)), "the CHECK is added NOT VALID");
    assert.ok(alters.some((s) => /VALIDATE CONSTRAINT/i.test(s)), "and validated after");
    assert.ok(statements.some((s) => /PROCEDURE[\s\S]*LIMIT[\s\S]*COMMIT/i.test(s)), "the backfill commits batch by batch");
  });

  // Runs last: it takes the column away to stand where 0719 starts.
  test.skip("an order refunded in full, then paid a balance: partially refunded after the backfill, run twice", async () => {
    const refunded = await chargedBefore0719(true);
    const paid = await chargedBefore0719(false);
    await w.t.pool.query("alter table base.cm__orders drop column exchange_paid_minor");
    const client = await w.t.pool.connect();
    try {
      await runMigrationFile(client, FILE);
      await runMigrationFile(client, FILE); // replay: nothing changes
    } finally { client.release(); }
    const money = async (o: Json) => (await w.t.pool.query("select financial_status, captured_minor::text as captured, refunded_minor::text as refunded, exchange_paid_minor::text as exchange from base.cm__orders where id = $1", [o.id])).rows[0];
    assert.deepEqual(await money(refunded), { financial_status: "partially_refunded", captured: String(BigInt(refunded.capturedMinor) + 1000n), refunded: String(refunded.capturedMinor), exchange: "1000" });
    assert.deepEqual(await money(paid), { financial_status: "paid", captured: String(BigInt(paid.capturedMinor) + 1000n), refunded: "0", exchange: "1000" });
    const { rows: [check] } = await w.t.pool.query("select convalidated from pg_constraint where conname = 'cm__orders_exchange_paid_minor_check'");
    assert.equal(check?.convalidated, true, "the CHECK is there and validated");
    const refs = new Set([`#${refunded.number}`, `#${paid.number}`]);
    assert.equal(formatViolations((await checkInvariants(w.t.pool)).filter((v) => refs.has(v.ref))), "");
  });
});
