// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// exchange_paid_matches_charges (scripts/check-invariants.sql) read cm__return_settlements once per order, a lateral
// subquery over a table with no index by order: at 100k orders the full check ran for minutes. The charges are now summed once, grouped by order,
// and joined. The rule is unchanged: an order whose exchange_paid_minor is not what its succeeded exchange charges took, or whose charge has no
// matching sale, is reported, and a sound one is not.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { deliver, stripeEvent } from "./test-support.ts";
import { checkInvariants } from "./invariants.ts";

const SQL = readFileSync(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8").replace(/;\s*$/, "");

type PlanNode = { "Node Type": string; "Relation Name"?: string; "Actual Loops"?: number; Plans?: PlanNode[] };
const scans = (node: PlanNode, out: PlanNode[] = []): PlanNode[] => {
  if (node["Relation Name"] === "cm__return_settlements") out.push(node);
  for (const child of node.Plans ?? []) scans(child, out);
  return out;
};

describe.skip("exchange_paid_matches_charges", () => {
  let w: OrderWorld;
  const orders: Json[] = [];
  before(async () => {
    w = await orderWorld("f4invex");
    // Three orders, each with an exchange balance paid (B back for A: 10.00), so the check has several orders with charges to read.
    for (let i = 0; i < 3; i++) {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
        returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "COLOR" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 1 }],
      }, 201)).return as Json;
      const s = (await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
      const ev = stripeEvent("checkout.session.completed", { id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000,
        currency: "cad", payment_intent: `pi_f4_invex_${i}`, metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: ret.id, return_settlement_id: s.id } });
      assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200);
      orders.push(order);
    }
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const exchangeViolations = async () => (await checkInvariants(w.t.pool)).filter((v) => v.invariant === "exchange_paid_matches_charges").map((v) => v.ref).sort();

  test.skip("reads the settlements once for the whole check, not once per order", async () => {
    const { rows: [row] } = await w.t.pool.query(`explain (analyze, format json) ${SQL}`);
    const found = scans(row["QUERY PLAN"][0].Plan);
    assert.ok(found.length > 0, "the check reads cm__return_settlements");
    assert.deepEqual(found.map((n) => n["Actual Loops"]), found.map(() => 1), JSON.stringify(found.map((n) => [n["Node Type"], n["Actual Loops"]])));
  });

  test.skip("a sound order passes; a wrong exchange_paid_minor and a charge with no sale are reported", async () => {
    assert.deepEqual(await exchangeViolations(), []);
    const [, wrongTotal, noSale] = orders;
    await w.t.pool.query("update base.cm__orders set exchange_paid_minor = exchange_paid_minor + 1 where id = $1", [wrongTotal.id]);
    // A sale for some other amount does not book the charge.
    await w.t.pool.query("alter table base.cm__payment_transactions disable trigger user");
    try {
      await w.t.pool.query("update base.cm__payment_transactions set amount_minor = amount_minor - 1 where order_id = $1 and provider_event_id like 'exchange:%'", [noSale.id]);
    } finally { await w.t.pool.query("alter table base.cm__payment_transactions enable trigger user"); }
    assert.deepEqual(await exchangeViolations(), [`#${wrongTotal.number}`, `#${noSale.number}`].sort());
  });
});
