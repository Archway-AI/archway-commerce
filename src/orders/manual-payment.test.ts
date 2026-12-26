import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("manual order payments", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("manual"); });
  after(async () => { await w.done(); });

  async function draft(paymentPending: boolean) {
    const d = (await w.ok("POST", "/draft-orders", {
      email: "shopper@example.test", lines: [{ title: "Special order", quantity: 1, priceMinor: 1950 }],
    }, 201)).draftOrder;
    return w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version, paymentPending }, 201);
  }

  const fields = `displayFinancialStatus canMarkAsPaid transactions(first:10) { kind status gateway amountSet { shopMoney { amount } } }`;
  const markDocument = `mutation($id:ID!) {
    payment:orderMarkAsPaid(input:{id:$id}) { order { ${fields} } userErrors { field message code } }
  }`;
  const createDocument = `mutation($id:ID!, $amount:MoneyInput, $method:String, $time:DateTime) {
    payment:orderCreateManualPayment(id:$id,amount:$amount,paymentMethodName:$method,processedAt:$time) {
      order { ${fields} } userErrors { field message code }
    }
  }`;
  async function graphql(query: string, variables: object, key: string = randomUUID(), token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    const result = await response.json() as Json;
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data.payment;
  }

  test("Admin records one manual sale per pending order, with no checkout or second sale on retry", async () => {
    const sessions = w.stripe.sessions.size;
    for (const doc of [markDocument, createDocument]) {
      const { order } = await draft(true);
      const id = "gid://shopify/Order/" + order.id;
      assert.equal((await graphql("query($id:ID!) { payment:order(id:$id) { canMarkAsPaid } }", { id })).canMarkAsPaid, true);
      const amount = { amount: "19.50", currencyCode: "CAD" };
      const args = doc === markDocument ? { id } : { id, amount, method: "manual" };
      const key = randomUUID();
      const result = await graphql(doc, args, key);
      assert.deepEqual(result.userErrors, []);
      assert.equal(result.order.canMarkAsPaid, false);
      assert.equal(result.order.displayFinancialStatus, "PAID");
      assert.deepEqual(result.order.transactions.map((tx: Json) =>
        [tx.kind, tx.status, tx.gateway, Number(tx.amountSet.shopMoney.amount)]), [["SALE", "SUCCESS", "manual", 19.5]]);
      assert.deepEqual(await graphql(doc, args, key), result);
      assert.ok((await graphql(markDocument, { id })).userErrors.length);
      assert.equal((await w.events("orders/paid")).filter(e => e.order_number === order.number).length, 1);
    }
    assert.equal(w.stripe.sessions.size, sessions);
    assert.deepEqual(await w.violations(), []);
  });

  test("Admin refuses incompatible terms and holds the full balance for approval", async () => {
    const { order } = await draft(true);
    const id = "gid://shopify/Order/" + order.id;
    for (const [args, code] of [
      [{ amount: { amount: "18", currencyCode: "CAD" } }, "INVALID"],
      [{ amount: { amount: "20", currencyCode: "CAD" } }, "AMOUNT_EXCEEDS_BALANCE"],
      [{ amount: { amount: "0", currencyCode: "CAD" } }, "AMOUNT_NOT_POSITIVE"],
      [{ amount: { amount: "19.50", currencyCode: "USD" } }, "CURRENCY_MISMATCH"],
      [{ method: "stripe" }, "GATEWAY_NOT_FOUND"],
      [{ time: "2025-01-01T00:00:00Z" }, "PROCESSED_AT_INVALID"],
    ] as const) {
      const rejected = await graphql(createDocument, { id, ...args });
      assert.equal(rejected.order, null);
      assert.equal(rejected.userErrors[0].code, code);
    }
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Operator" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Assistant", onBehalfOf: staff.id });
    const waiting = await graphql(createDocument, { id }, randomUUID(), agent.key);
    assert.equal(waiting.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal((await w.events("orders/paid")).filter(e => e.order_number === order.number).length, 0);
  });

  test("two confirmations of a pending manual order record exactly one payment and one paid event", async () => {
    const sessions = w.stripe.sessions.size;
    const { order, paymentUrl } = await draft(true);
    assert.equal(paymentUrl, null);
    assert.equal(w.stripe.sessions.size, sessions);
    const paidOrders = async () => (await w.admin("GET", "/reports/orders?interval=total")).json.totals.paid_orders;
    const beforePaid = await paidOrders();
    const mark = () => w.admin("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    const results = await Promise.all([mark(), mark()]);
    assert.deepEqual(results.map(x => x.status).sort(), [200, 409]);
    const details = (await w.admin("GET", `/orders/${order.number}`)).json;
    assert.equal(details.order.financialStatus, "paid");
    assert.deepEqual(details.paymentTransactions.map((t: { kind: string; amountMinor: string }) => [t.kind, t.amountMinor]), [["manual", "1950"]]);
    assert.equal(await paidOrders(), beforePaid + 1);
    assert.equal((await w.events("orders/paid")).filter(e => e.order_number === order.number).length, 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("an idempotent retry returns the same receipt after payment", async () => {
    const { order } = await draft(true);
    const request = () => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/mark-as-paid`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "idempotency-key": "same-payment", "content-type": "application/json" },
      body: JSON.stringify({ id: order.id }),
    });
    const first = await request();
    const again = await request();
    assert.equal(first.status, 200);
    assert.equal(again.status, 200);
    const receipt = await first.json();
    assert.deepEqual(receipt, await again.json());
    // The payment committed, but the worker lost the connection before reporting success.
    await w.t.pool.query(`update base.cm__gov_requests set status='approved', outcome=null, claimed_at=now()-interval '2 hours'
      where org_id=$1 and id=$2`, [w.shop.orgId, first.headers.get("x-governance-request")]);
    const resumed = await request();
    assert.equal(resumed.status, 200);
    assert.deepEqual(receipt, await resumed.json());
    const event = (await w.events("orders/paid")).filter(e => e.order_number === order.number);
    assert.equal(event.length, 1);
    assert.equal(typeof event[0].id, "number");
    assert.equal(event[0].totalMinor, "1950");
    assert.equal(event[0].separate_payment, true);
  });

  test("an approval cannot settle a changed amount; a new request collects the edited balance", async () => {
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Payments" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Assistant", onBehalfOf: staff.id });
    const { order } = await draft(true);
    const mark = `/orders/${order.number}/mark-as-paid`;
    const pending = await w.admin("POST", mark, { id: order.id }, agent.key);
    assert.equal(pending.status, 202);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "owner", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
    const rejected = await w.admin("POST", `/approvals/${pending.json.requestId}/approve`, {});
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.approval.status, "failed");
    assert.equal(rejected.json.approval.outcome.code, "INVALID", "the request keeps the refusal's code, not the engine's message");
    assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.financialStatus, "pending");
    const settled = await w.ok("POST", mark, { id: order.id });
    assert.equal(settled.transaction.amountMinor, "2950");
    assert.deepEqual(await w.violations(), []);
  });

  test("sales reports keep the quantities and discounts settled by a manual payment", async () => {
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "buyer@example.test", lines: [{ title: "Custom", quantity: 2, priceMinor: 1001 }],
      // No tax, so the edit below needs no Stripe Tax quote.
      discountMinor: 101, shipping: { title: "Shipping", priceMinor: 40 },
    }, 201);
    const { order } = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, { expectedVersion: draftOrder.version, paymentPending: true }, 201);
    await w.t.pool.query("update base.cm__orders set placed_at='2001-09-01T12:00:00Z' where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    const path = `/orders/${order.number}`;
    const lineId = (await w.admin("GET", path)).json.lines[0].id;
    await w.ok("POST", `${path}/edits`, { by: "owner", changes: [
      { op: "set_quantity", lineId, quantity: 3 }, { op: "add", variantId: w.shop.B.id, quantity: 1 },
    ] }, 201);
    const paid = await w.ok("POST", `${path}/mark-as-paid`, { id: order.id });
    assert.equal(paid.transaction.amountMinor, "3892");
    const report = async (kind: string) => (await w.admin("GET", `/reports/${kind}?from=2001-09-01&to=2001-09-01&interval=total`)).json;
    const sales = await report("sales");
    assert.equal(sales.reconciliation.order_ledger_charged, 3892);
    assert.equal(sales.reconciliation.reconciles, true);
    assert.deepEqual([sales.totals.gross_sales, sales.totals.discounts, sales.totals.total_sales], [4003, 151, 3892]);

    await w.ok("POST", `${path}/edits`, { by: "owner", changes: [
      { op: "set_quantity", lineId, quantity: 1 }, { op: "add", variantId: w.shop.A.id, quantity: 1 },
    ] }, 201);
    assert.deepEqual((await report("sales")).totals, sales.totals);
    for (const kind of ["sales-by-product", "sales-by-variant"]) {
      const byItem = await report(kind);
      assert.equal(byItem.reconciliation.gross_sales_reconcile, true);
      assert.equal(byItem.reconciliation.discounts_reconcile, true);
      assert.deepEqual([byItem.totals.quantity_ordered, byItem.totals.gross_sales, byItem.totals.discounts], [4, 4003, 151]);
    }
    assert.equal((await report("orders")).totals.units_ordered, 4);
  });

  test("a Stripe link, a Stripe-paid order and a cancelled manual order all refuse manual payment", async () => {
    const linked = (await draft(false)).order;
    const paid = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const cancelled = (await draft(true)).order;
    await w.ok("POST", `/orders/${cancelled.number}/cancel`, { reason: "customer", restock: true, by: "owner" });
    for (const order of [linked, paid, cancelled]) {
      const result = await w.admin("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
      assert.equal(result.status, 409);
      assert.ok(result.json.userErrors[0].code);
    }
  });
});
