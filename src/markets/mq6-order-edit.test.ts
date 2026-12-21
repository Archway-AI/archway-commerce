// MQ6 merge of lanes MKT and ORD: a line that an order edit adds is priced in the order's market and currency, at the rate the
// order froze, and the edit's balance, its collection and its refund carry both the order's money and the shop's money.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { disputes, orderLines, orders, variants } from "../db/schema.ts";
import { exponentsOf, shopShare, shopSharesInRun } from "./convert.ts";
import { marketWorld } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

type Json = Record<string, any>;
let w: MarketWorld;
before(async () => { w = await marketWorld("mq6edit"); });
after(async () => { await w.done(); });

describe("MQ6 MKT x ORD: an order edit prices an added line in the order's market and currency", () => {
  test("a CAD order's edit adds a fixed-price and a converted line in CAD, collects CAD, and its receipts and refund carry USD shop money", async () => {
    const { cartIn, pay, startCheckout } = await import("./test-support.ts");
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 701);
    assert.equal(order.currency, "CAD");
    assert.equal(order.shopCurrency, "USD");
    const [aLine] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id)));
    const total = order.totalMinor, shopTotal = order.shopTotalMinor!;

    // The edit: B has the market's fixed price (CAD 15.00); a second A is the shop price converted at the order's rate, like the first.
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    assert.equal(s.currency, "CAD");
    const b = await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.B.gid, quantity: 1 }, 201);
    const a = await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.gid, quantity: 1, allowDuplicates: true }, 201);
    const added = (a.calculatedOrder as Json).lines.filter((l: Json) => l.kind === "variant").map((l: Json) => [l.variantId, l.unitPriceMinor]);
    assert.deepEqual(added, [[w.shop.B.id, "1500"], [w.shop.A.id, aLine.unitPriceMinor.toString()]]);
    assert.equal((b.calculatedOrder as Json).totals.differenceMinor, "1500");
    const difference = 1500n + aLine.unitPriceMinor;
    assert.equal((a.calculatedOrder as Json).totals.differenceMinor, difference.toString());

    // The commit owes the difference in CAD, and the payment link asks Stripe for CAD.
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.equal(done.balance.amountMinor, difference.toString());
    const [linkId, link] = [...w.stripe.sessions.entries()].find(([, v]) => (v.params.metadata as Json | undefined)?.order_edit_id === done.orderEdit.id)!;
    const asked = (link.params.line_items as Json[])[0].price_data;
    assert.deepEqual([asked.currency, asked.unit_amount], ["cad", Number(difference)]);
    const paid = stripeEvent("checkout.session.completed", { id: linkId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete", amount_total: Number(difference), currency: "cad", payment_intent: "pi_mq6_edit" });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);

    // Refund the B line's CAD 15.00. It goes back to the edit's own payment, in CAD.
    const refund = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 1500, reason: "B returned" });
    assert.equal(refund.status, 201, JSON.stringify(refund.json));
    const call = w.stripe.refundCalls.filter((c) => (c.params.metadata as Json).order_id === order.id).at(-1)!;
    assert.deepEqual([call.params.payment_intent, call.params.amount], ["pi_mq6_edit", 1500]);

    // Both currencies on every receipt: the sale, the edit's collection and the refund (Shopify's presentment and shop money).
    const [fresh] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.equal(fresh.capturedMinor, total + difference);
    assert.equal(fresh.refundedMinor, 1500n);
    const { orderNode: adminOrderNode } = await import("../admin-graphql/queries.ts");
    const transactions = await adminOrderNode({ db: w.db, orgId: w.shop.orgId, memo: new Map() } as never, fresh).transactions({ first: 10 });
    const adminReceipts = (kind: string) => transactions.filter((t) => t.kind === kind).map(({ amountSet: { presentmentMoney: p, shopMoney: s } }) =>
      [p.currencyCode, Math.round(Number(p.amount) * 100), s.currencyCode, Math.round(Number(s.amount) * 100)]);
    assert.deepEqual(adminReceipts("SALE"), [
      ["CAD", Number(total), "USD", Number(shopTotal)],
      ["CAD", Number(difference), "USD", Math.round(Number(difference * shopTotal) / Number(total))],
    ]);
    assert.deepEqual(adminReceipts("REFUND"), [["CAD", 1500, "USD", Math.round(1500 * Number(shopTotal) / Number(total))]]);
    const { orderNode } = await import("../customer/account.ts");
    const ctx = { db: w.db, deps: w.c.deps, secret: "s".repeat(32), principal: { orgId: w.shop.orgId, customerId: "00000000-0000-0000-0000-000000000000" }, memo: new Map() };
    type Money = { amount: string; currencyCode: string };
    const rows = await (orderNode(ctx as never, fresh).transactions as () => Promise<{ kind: string; transactionAmount: { presentmentMoney: Money; shopMoney: Money } }[]>)();
    const cents = (m: Money) => [m.currencyCode, Math.round(Number(m.amount) * 100)];
    const both = (kind: string) => rows.filter((r) => r.kind === kind).map((r) => [cents(r.transactionAmount.presentmentMoney), cents(r.transactionAmount.shopMoney)]);
    assert.deepEqual(both("SALE"), [
      [["CAD", Number(total)], ["USD", Number(shopTotal)]],
      [["CAD", Number(difference)], ["USD", Number(shopShare(difference, total, shopTotal, fresh.exchangeRate, exponentsOf("CAD", "USD")))]],
    ]);
    assert.deepEqual(both("REFUND"), [[["CAD", 1500], ["USD", Number(shopSharesInRun([1500n], total, shopTotal, fresh.exchangeRate, exponentsOf("CAD", "USD"))[0])]]]);
    // The shop money follows the order's frozen rate (CAD 1.36 per USD), to within the cent the shop total itself was rounded to.
    assert.ok(Math.abs(Number(shopShare(difference, total, shopTotal, fresh.exchangeRate, exponentsOf("CAD", "USD"))) - Number(difference) / 1.36) <= 1);
    assert.deepEqual(await w.violations(), []);

    // A chargeback on the edit's own payment is the order's dispute: recorded and flagged, not acknowledged and dropped.
    const dispute = stripeEvent("charge.dispute.created", {
      id: "dp_mq6_edit", object: "dispute", amount: 1500, currency: "cad", charge: "ch_mq6_edit", payment_intent: "pi_mq6_edit", reason: "fraudulent", status: "needs_response",
      created: Math.floor(Date.now() / 1000), evidence_details: { due_by: Math.floor(Date.now() / 1000) + 7 * 86400 },
    });
    assert.equal((await deliver(w.app, w.shop.orgId, dispute)).status, 200);
    const [row] = await w.db.select().from(disputes).where(and(eq(disputes.orgId, w.shop.orgId), eq(disputes.stripeDisputeId, "dp_mq6_edit")));
    assert.equal(row?.orderId, order.id);
    const [flagged] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.match(flagged.attentionReason ?? "", /Dispute dp_mq6_edit/);
  });

  test("an order in the shop currency still adds lines at the shop price", async () => {
    const { cartIn, pay, startCheckout } = await import("./test-support.ts");
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "US", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 702);
    assert.equal(order.currency, "USD");
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    const b = await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.B.gid, quantity: 1 }, 201);
    const line = (b.calculatedOrder as Json).lines.find((l: Json) => l.kind === "variant");
    const [variant] = await w.db.select().from(variants).where(eq(variants.id, w.shop.B.id));
    assert.equal(line.unitPriceMinor, variant.priceMinor.toString());
    assert.equal((b.calculatedOrder as Json).totals.differenceMinor, variant.priceMinor.toString());
  });
});
