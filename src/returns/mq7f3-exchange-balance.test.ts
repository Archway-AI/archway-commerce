// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// An exchange upgrade's balance is money the order took. B (10.00) is returned for A (20.00), so the exchange owes 10.00.
//   * Paid, the 10.00 is on the order: a succeeded sale in cm__payment_transactions named by its payment intent (Finance links the payout's
//     balance transaction to the order by it, src/finance/sync.ts linkOrders), the order's captured amount, and its current total, so nothing
//     shows as owed or as refundable. The money invariants (scripts/check-invariants.sql) hold.
//   * Unpaid, the exchange item does not ship (the guard is on the fulfilment itself, so every way to ship meets it).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { API_VERSION } from "../http/api-version.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("an exchange upgrade's balance", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f3exbal"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function upgrade() {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "COLOR" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 1 }],
    }, 201)).return;
    assert.equal(ret.financialSummary.netDifferenceMinor, "1000");
    return { order, ret };
  }

  async function pay(order: Json, ret: Json, pi: string) {
    const settled = await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201);
    const ev = stripeEvent("checkout.session.completed", {
      id: settled.settlement.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: pi,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: ret.id, return_settlement_id: settled.settlement.id },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, ev)).status, 200, "a replayed webhook");
    return settled.settlement.id as string;
  }

  test.skip("the exchange item does not ship until the balance is paid", async () => {
    const { order, ret } = await upgrade();
    const early = await w.admin("POST", `/orders/${order.number}/fulfillments`, {});
    assert.equal(early.status, 409, `shipping before the balance is paid: ${JSON.stringify(early.json).slice(0, 300)}`);
    // The same guard meets the Admin GraphQL fulfillmentCreate (it runs cm.fulfillment.create, which ships through createFulfillment).
    const gql = async (query: string, variables: Json) => {
      const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text.slice(0, 300));
      return JSON.parse(text) as Json;
    };
    const fos = await gql(`query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 10) { nodes { id lineItems(first: 10) { nodes { id remainingQuantity } } } } } }`,
      { id: `gid://shopify/Order/${order.legacyId}` });
    const open = fos.data.order.fulfillmentOrders.nodes.filter((fo: Json) => fo.lineItems.nodes.some((l: Json) => l.remainingQuantity > 0));
    assert.ok(open.length > 0, `the exchange item waits on a fulfillment order: ${JSON.stringify(fos).slice(0, 300)}`);
    const viaGql = await gql(`mutation($f: FulfillmentInput!) { fulfillmentCreate(fulfillment: $f) { fulfillment { id } userErrors { message code } } }`, { f: {
      lineItemsByFulfillmentOrder: open.slice(0, 1).map((fo: Json) => ({ fulfillmentOrderId: fo.id,
        fulfillmentOrderLineItems: fo.lineItems.nodes.filter((l: Json) => l.remainingQuantity > 0).map((l: Json) => ({ id: l.id, quantity: l.remainingQuantity })) })),
    } });
    assert.equal(viaGql.data?.fulfillmentCreate?.fulfillment ?? null, null, `GraphQL shipped before the balance is paid: ${JSON.stringify(viaGql).slice(0, 300)}`);
    assert.match(JSON.stringify(viaGql.data?.fulfillmentCreate?.userErrors ?? viaGql.errors ?? []), /balance is not paid yet/, JSON.stringify(viaGql).slice(0, 300));
    const { rows: [shipped] } = await w.t.pool.query("select count(*)::int n from base.cm__fulfillments where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    assert.equal(shipped.n, 1, "only the first shipment of B");
    await pay(order, ret, "pi_f3_exbal_ship");
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
  });

  test.skip("the paid balance is a sale on the order, in its captured amount and its current total, and the books add up", async () => {
    const { order, ret } = await upgrade();
    const before = (await w.ok("GET", `/orders/${order.number}`, undefined)).order;
    await pay(order, ret, "pi_f3_exbal_paid");
    const { rows: sales } = await w.t.pool.query(
      "select amount_minor::text as amount, stripe_object_id as pi from base.cm__payment_transactions where org_id = $1 and order_id = $2 and kind = 'sale' and status = 'succeeded' and stripe_object_id = $3",
      [w.shop.orgId, order.id, "pi_f3_exbal_paid"]);
    assert.deepEqual(sales, [{ amount: "1000", pi: "pi_f3_exbal_paid" }], "one sale for the exchange payment, however often the webhook comes");
    const { rows: [money] } = await w.t.pool.query("select captured_minor::text as captured from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    assert.equal(BigInt(money.captured), BigInt(order.capturedMinor) + 1000n);
    const now = (await w.ok("GET", `/orders/${order.number}`, undefined)).order;
    assert.equal(BigInt(now.currentTotalMinor), BigInt(before.currentTotalMinor) + 1000n, "the current total counts the exchange paid");
    assert.equal(now.amountOwedMinor, "0");
    const rendered = (await w.rendered("orders/updated")).filter((r: Json) => r.body?.id === Number(order.legacyId)).at(-1);
    if (rendered) assert.equal(Math.round(Number(rendered.body.current_total_price) * 100), Number(now.currentTotalMinor));
    const found = (await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`);
    assert.equal(formatViolations(found), "");
  });

  // Runs last: it takes the column away to stand where 0719 starts.
  test.skip("0719 books a charge that succeeded before it, a payment link with no payment intent among them", async () => {
    const { order, ret } = await upgrade();
    const settled = await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201);
    // Before 0719 a paid charge was marked succeeded and nothing more. A checkout session can complete without a payment intent on the event.
    await w.t.pool.query("update base.cm__return_settlements set status = 'succeeded', stripe_payment_intent_id = null where org_id = $1 and id = $2", [w.shop.orgId, settled.settlement.id]);
    await w.t.pool.query("alter table base.cm__orders drop column exchange_paid_minor");
    const file = readFileSync(new URL("../../db/0719_order_exchange_paid.sql", import.meta.url), "utf8");
    const client = await w.t.pool.connect();
    try {
      await runMigrationFile(client, file);
      await runMigrationFile(client, file); // replay: nothing changes
    } finally { client.release(); }
    const { rows: sales } = await w.t.pool.query(
      "select amount_minor::text as amount, stripe_object_id as ref from base.cm__payment_transactions where org_id = $1 and order_id = $2 and provider_event_id = $3",
      [w.shop.orgId, order.id, `exchange:${settled.settlement.id}`]);
    assert.deepEqual(sales, [{ amount: "1000", ref: settled.settlement.stripeCheckoutSessionId }], "the sale is named by the checkout session, as the code names it");
    const { rows: [money] } = await w.t.pool.query("select captured_minor::text as captured, exchange_paid_minor::text as paid from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    assert.deepEqual(money, { captured: String(BigInt(order.capturedMinor) + 1000n), paid: "1000" });
  });
});
