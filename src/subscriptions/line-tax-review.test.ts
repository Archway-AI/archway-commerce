// cm.order.clear_line_tax_review (TAXCALC5 item 4). A renewal whose paid invoice does not list every line leaves its line in tax review: the line's
// return and any edit that changes it are refused. A person who finds the line's tax in Stripe clears the review, with a reason. Level 1, a
// person only: an agent key is refused, staff wait for a second person, the owner acts directly. The ledger and the event keep who and why.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, desc, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { govRequests, orderLines, orders, outbox, sellingPlans, shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { operatorManifest } from "../events/manifest.ts";
import { DEFAULT_RULES, evaluate } from "../governance/policy.ts";
import { actionNeeds } from "../apps/scopes.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world, type World } from "./test-support.ts";

describe("clearing a line's tax review", () => {
  let w: World;
  let checkoutId: string;
  let staffKey: string;
  let agentKey: string;
  before(async () => {
    w = await world("taxreview", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }]));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
    checkoutId = started.checkout.id;
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    const staff = await (await w.admin("/keys", { kind: "person", role: "staff", display: "Staff Sam" })).json();
    const agent = await (await w.admin("/keys", { kind: "agent", display: "Tax bot", onBehalfOf: staff.id })).json();
    [staffKey, agentKey] = [staff.key, agent.key];
  });
  after(async () => { await settleBackgroundEmails(); await w.t.drop(); });

  /**
   * A paid renewal whose one invoice line carries its tax as included in the price, which a tax-exclusive line cannot take: the line's tax cannot be
   * read, so it is in review. (An invoice whose lines come in pages no longer is: the webhook reads the rest from Stripe.)
   */
  async function reviewLine(id: string) {
    const event = stripeEvent("invoice.paid", { ...invoiceObject(w, checkoutId, { id, total: 2034, tax: 234 }),
      lines: { has_more: false, data: [{ id: `il_${id}`, amount: 1800, quantity: 2, tax_amounts: [{ amount: 234, inclusive: true }] }] } });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, id));
    const [line] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    assert.equal(line.taxRecoveryState, "review");
    return { order, line };
  }
  const clear = (orderId: string, lineId: string, body: Record<string, unknown>, token?: string) =>
    w.admin(`/orders/${orderId}/lines/${lineId}/clear-tax-review`, body, "POST", token);

  test("the owner clears it with the tax and a reason: the line is known, the return goes on, and the ledger and event say who and why", async () => {
    const { order, line } = await reviewLine("in_review_owner");
    const refused = await w.admin(`/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] });
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /TAX_RECONCILIATION_REQUIRED/);

    assert.equal((await clear(order.id, line.id, { taxMinor: 234 })).status, 400, "a reason is required");
    assert.equal((await clear(order.id, line.id, { taxMinor: -1, reason: "x" })).status, 400);
    assert.equal((await clear(order.id, line.id, { taxMinor: 235, reason: "more than the order's tax" })).status, 409, "no line holds more tax than its order");
    const cleared = await clear(order.id, line.id, { taxMinor: 234, reason: "Stripe invoice in_review_owner shows 234 tax on this line" });
    assert.equal(cleared.status, 200, await cleared.clone().text());
    const [after] = await w.t.db.select().from(orderLines).where(eq(orderLines.id, line.id));
    assert.deepEqual([after.taxRecoveryState, after.editedTaxMinor], ["known", 234n]);

    // The latest request: the refused one before it is in the ledger too.
    const [request] = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.order.clear_line_tax_review")))
      .orderBy(desc(govRequests.id)).limit(1);
    assert.deepEqual([request.status, request.approval, (request.params as { reason: string }).reason, (request.requester as { kind: string }).kind],
      ["executed", "self_owner", "Stripe invoice in_review_owner shows 234 tax on this line", "person"]);
    const events = await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "orders/line_tax_review_cleared")));
    assert.equal(events.length, 1);
    assert.deepEqual((({ line_id, tax_minor, reason }) => ({ line_id, tax_minor, reason }))(events[0].payload as Record<string, string>),
      { line_id: line.id, tax_minor: "234", reason: "Stripe invoice in_review_owner shows 234 tax on this line" });

    const corrected = await clear(order.id, line.id, { taxMinor: 230, reason: "I misread the invoice: 230" });
    assert.equal(corrected.status, 200, await corrected.clone().text());
    assert.equal((await w.t.db.select().from(orderLines).where(eq(orderLines.id, line.id)))[0].editedTaxMinor, 230n, "a person corrects a figure they typed, once");
    const [correction] = await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "orders/line_tax_review_cleared"))).orderBy(desc(outbox.id)).limit(1);
    const payload = correction.payload as Record<string, string>;
    assert.equal(payload.corrected_from_minor, "234", "a correction says the figure it replaced");
    const declared = EVENT_CATALOGUE["orders/line_tax_review_cleared"].payload as { properties: Record<string, unknown> };
    assert.deepEqual(Object.keys(payload).filter(k => !(k in declared.properties)), [], "the catalogue declares every field the event carries");
    assert.equal((await clear(order.id, line.id, { taxMinor: 234, reason: "again" })).status, 409, "a second correction is refused");
    assert.equal((await w.admin(`/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] })).status, 201);
  });

  test("an agent key is refused; a staff person's request waits for a second person", async () => {
    const { order, line } = await reviewLine("in_review_staff");
    const byAgent = await clear(order.id, line.id, { taxMinor: 234, reason: "bot" }, agentKey);
    assert.equal(byAgent.status, 403, await byAgent.clone().text());
    const byStaff = await clear(order.id, line.id, { taxMinor: 234, reason: "Checked in Stripe" }, staffKey);
    assert.equal(byStaff.status, 202, await byStaff.clone().text());
    const { requestId } = await byStaff.json() as { requestId: string };
    const [still] = await w.t.db.select().from(orderLines).where(eq(orderLines.id, line.id));
    assert.equal(still.taxRecoveryState, "review", "nothing changes until a second person approves");
    const approved = await w.admin(`/approvals/${requestId}/approve`, { note: "Matches the invoice" });
    assert.equal(approved.status, 200, await approved.clone().text());
    const [after] = await w.t.db.select().from(orderLines).where(eq(orderLines.id, line.id));
    assert.deepEqual([after.taxRecoveryState, after.editedTaxMinor], ["known", 234n]);
    const [request] = await w.t.db.select().from(govRequests).where(eq(govRequests.id, requestId));
    assert.deepEqual([request.status, request.approval, (request.requester as { display: string }).display, request.approverId !== null && request.approverId !== request.requesterId],
      ["executed", "person", "Staff Sam", true], "the ledger keeps who asked and who approved");
  });

  test("the rule: level 1, no app scope, no operator tool, and a person only", () => {
    assert.equal(DEFAULT_RULES["cm.order.clear_line_tax_review"].level, 1);
    assert.equal(actionNeeds("cm.order.clear_line_tax_review"), null);
    assert.equal(operatorManifest("/admin/v1/orgs/x").writes.some((t) => t.action === "cm.order.clear_line_tax_review"), false);
    const actor = { id: "a", display: "A", orgId: "o", role: "owner" as const };
    assert.equal(evaluate(DEFAULT_RULES, "cm.order.clear_line_tax_review", {}, { ...actor, kind: "agent" }).code, "person_only");
    assert.equal(evaluate(DEFAULT_RULES, "cm.order.clear_line_tax_review", {}, { ...actor, kind: "person" }).approval, "self_owner");
  });

  test("a line an edit added holds the edit's tax, not the order's: it does not count against the figure set by hand (VTAXCALC6 K2)", async () => {
    const { order, line } = await reviewLine("in_review_k2");
    await w.t.pool.query("update base.cm__inventory_levels set on_hand=500 where org_id=$1", [w.shop.orgId]);
    const rate = w.stripe.taxRateBps;
    w.stripe.taxRateBps = 1300;
    try {
      const { calculatedOrder: session } = await (await w.admin(`/orders/${order.id}/edit-sessions`, {})).json() as { calculatedOrder: { id: string } };
      assert.equal((await w.admin(`/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 })).status, 201);
      const committed = await w.admin(`/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" });
      assert.equal(committed.status, 201, await committed.clone().text());
    } finally {
      w.stripe.taxRateBps = rate;
    }
    const [added] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orderId, order.id), eq(orderLines.variantId, w.shop.A.id)));
    assert.ok((added.editedTaxMinor ?? added.taxMinor) > 0n, "the added line holds the tax the edit charged");
    const cleared = await clear(order.id, line.id, { taxMinor: 234, reason: "the whole renewal tax is this line's" });
    assert.equal(cleared.status, 200, await cleared.clone().text());
    const over = await clear(order.id, line.id, { taxMinor: 235, reason: "corrected" });
    assert.equal(over.status, 409, "the order was charged 234: the line holds no more");
  });
});

describe("clearing the tax review of a renewal's two lines", () => {
  let w: World;
  let checkoutId: string;
  before(async () => {
    w = await world("taxreview2", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const gid = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: gid }, { variant: w.shop.A, quantity: 1, plan: gid }]));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
    checkoutId = started.checkout.id;
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  });
  after(async () => { await settleBackgroundEmails(); await w.t.drop(); });
  const clear = (orderId: string, lineId: string, body: Record<string, unknown>) => w.admin(`/orders/${orderId}/lines/${lineId}/clear-tax-review`, body, "POST");

  test("two lines through a real renewal: together they hold no more than the order's tax, one correction before a return, and the order's reason goes with the last review", async () => {
    // The renewal of a contract with two lines (900 and 1800), its invoice paid with 351 tax and listing none of its lines, even when the webhook asks
    // Stripe for the rest: both lines are in review.
    const event = stripeEvent("invoice.paid", { ...invoiceObject(w, checkoutId, { id: "in_review_two", total: 3051, tax: 351 }), lines: { has_more: true, data: [] } });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, "in_review_two"));
    const lines = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id)).orderBy(orderLines.unitPriceMinor);
    assert.deepEqual(lines.map(l => [l.unitPriceMinor, l.taxRecoveryState]), [[900n, "review"], [1800n, "review"]]);
    assert.match(order.attentionReason ?? "", /Renewal invoice tax cannot be matched/);
    const [cheap, dear] = lines;

    assert.equal((await clear(order.id, cheap.id, { taxMinor: 351, reason: "read the whole tax" })).status, 200);
    const over = await clear(order.id, dear.id, { taxMinor: 1, reason: "the rest" });
    assert.equal(over.status, 409, "the cheap line already holds all 351");
    assert.match(await over.text(), /its other lines hold 351: this line can hold at most 0, not 1/);
    assert.equal((await clear(order.id, cheap.id, { taxMinor: 117, reason: "corrected: 117 on the 900 line" })).status, 200, "one correction");
    assert.equal((await clear(order.id, dear.id, { taxMinor: 235, reason: "too much" })).status, 409, "351 - 117 = 234 is left");
    const last = await clear(order.id, dear.id, { taxMinor: 234, reason: "234 on the 1800 line" });
    assert.equal(last.status, 200, await last.clone().text());
    const [after] = await w.t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after.attentionReason?.includes("Renewal invoice tax cannot be matched") ?? false, false, `no line is left in review: the reason is cleared (${after.attentionReason})`);
    // The order update that took the reason away declares every field it sends (TAXREV4 P3).
    const [update] = await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "orders/updated"))).orderBy(desc(outbox.id)).limit(1);
    assert.ok(Object.hasOwn(update.payload as object, "attention_reason"));
    assert.deepEqual(Object.keys(update.payload as object).filter(k => !(k in EVENT_CATALOGUE["orders/updated"].payload.properties!)), [], "every field is in the catalogue");

    // A return of the 900 line takes back 900 + 117, never more than the line and its share of the tax.
    const made = await w.admin(`/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: cheap.id, quantity: 1 }] });
    assert.equal(made.status, 201, await made.clone().text());
    const ret = (await made.json() as { return: { id: string; version: number; returnLineItems: { id: string }[] } }).return;
    const approved = await (await w.admin(`/returns/${ret.id}/approve`, {})).json() as { return: { version: number } };
    assert.equal((await w.admin(`/returns/${ret.id}/receive`, { expectedVersion: approved.return.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] })).status, 200);
    const refunded = await w.admin(`/returns/${ret.id}/refund`, {});
    assert.equal(refunded.status, 201, await refunded.clone().text());
    assert.equal((await refunded.json() as { refund: { amountMinor: number } }).refund.amountMinor, 1017);
    assert.equal((await clear(order.id, dear.id, { taxMinor: 200, reason: "one more" })).status, 200, "the other line, with no return, may still be corrected once");
    assert.equal((await clear(order.id, cheap.id, { taxMinor: 100, reason: "after its return" })).status, 409, "corrected once already, and returned");
  });

});
