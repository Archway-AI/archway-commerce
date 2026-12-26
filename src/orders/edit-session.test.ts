// Staged order edits through the real app: begin, change, see the engine's totals, commit; the balance an increase leaves is collected with a payment
// link (and a payment for it lands through the webhook), a decrease is refunded through the existing refund; stock and the ledgers balance throughout.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { orderEdits, orderLines, orders, govRequests } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { governed } from "../governance/run.ts";
import { getSession, moneyInput, removeDiscount, updateDiscount, updateDiscountInput } from "./edit-session.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

const EDIT_ACTIONS = [
  "cm.order_edit.begin", "cm.order_edit.add_variant", "cm.order_edit.add_custom_item", "cm.order_edit.set_quantity", "cm.order_edit.add_discount", "cm.order_edit.update_discount", "cm.order_edit.remove_discount",
  "cm.order_edit.discard", "cm.order_edit.commit", "cm.order_edit.send_payment_link", "cm.order_edit.mark_paid", "cm.order.assess_risk", "cm.shop.set_risk_policy",
] as const;

describe("order edit actions are governed", () => {
  test("each is registered with an executor; the ones that settle money are flagged and wait for a person, staging acts", () => {
    const executors = buildExecutors({});
    for (const name of EDIT_ACTIONS as readonly ActionName[]) {
      assert.ok(ACTIONS[name], name);
      assert.ok(DEFAULT_RULES[name], name);
      assert.equal(typeof executors[name], "function", name);
    }
    for (const n of ["cm.order_edit.commit", "cm.order_edit.send_payment_link", "cm.order_edit.mark_paid"] as const) {
      assert.equal(ACTIONS[n].movesMoney, true, n);
      assert.equal(DEFAULT_RULES[n].level, 1, n);
    }
    for (const n of ["cm.order_edit.begin", "cm.order_edit.add_variant", "cm.order_edit.set_quantity", "cm.order_edit.add_discount", "cm.order_edit.update_discount", "cm.order_edit.discard"] as const) {
      assert.equal(ACTIONS[n].movesMoney, false, n);
      assert.equal(DEFAULT_RULES[n].level, 2, n);
    }
  });
});

describe("a money amount in Shopify's MoneyInput", () => {
  test("is read as minor units of the order's currency, and refuses what is not an amount", () => {
    assert.equal(moneyInput({ amount: "12.5", currencyCode: "CAD" }, "price", "CAD"), 1250n);
    assert.equal(moneyInput({ amount: "3" }, "price", "CAD"), 300n);
    assert.equal(moneyInput({ amount: "300", currencyCode: "JPY" }, "price", "JPY"), 300n);
    for (const bad of [{ amount: "-1" }, { amount: "1.234" }, { amount: "x" }, { amount: "5", currencyCode: "USD" }, { amount: "1.5", currencyCode: "JPY" }, "5", null]) {
      assert.throws(() => moneyInput(bad, "price", bad && typeof bad === "object" && (bad as any).currencyCode === "JPY" ? "JPY" : "CAD"), /price/, JSON.stringify(bad));
    }
  });
});

describe("staged order edits", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ordedit", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const lineOf = async (orderId: string, variantId: string) => (await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, orderId), eq(orderLines.variantId, variantId))))[0].id;
  const begin = async (order: { number: number }, by = "mike") => (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by }, 201)).calculatedOrder as Json;
  const detail = async (order: { number: number }) => (await w.admin("GET", `/orders/${order.number}`)).json;
  const edit = (sessionId: string) => `/edit-sessions/${sessionId}`;

  test("nothing on the order changes until the commit, and every step shows the engine's totals", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const stock = await w.level(w.shop.A.id);
    const session = await begin(order);
    assert.equal(session.status, "open");
    assert.equal(session.totals.differenceMinor, "0");
    assert.equal(session.totals.totalMinor, order.totalMinor.toString());
    assert.equal(session.balance.kind, "settled");

    const added = await w.ok("POST", edit(session.id) + "/variants", { variantId: w.shop.A.id, quantity: 2 }, 201);
    assert.equal(added.calculatedOrder.totals.differenceMinor, "4000");
    assert.equal(added.calculatedOrder.balance.kind, "owed");
    assert.equal(added.calculatedOrder.balance.amountMinor, "4000");
    const aLine = added.addedLineId;

    // 10 percent off the new line, then a quantity change: the engine allocates the discount again.
    const discounted = await w.ok("POST", `${edit(session.id)}/line-items/${aLine}/discounts`, { discount: { description: "Loyalty", percentValue: 10 } }, 201);
    assert.equal(discounted.calculatedOrder.totals.differenceMinor, "3600");
    const discountId = discounted.addedDiscountId;
    const more = await w.ok("PUT", `${edit(session.id)}/line-items/${aLine}/quantity`, { quantity: 3 });
    assert.equal(more.calculatedOrder.totals.differenceMinor, "5400");
    assert.equal(more.calculatedOrder.lines.find((l: Json) => l.id === aLine).discountMinor, "600");
    const gone = await w.ok("DELETE", `${edit(session.id)}/discounts/${discountId}`, undefined);
    assert.equal(gone.calculatedOrder.totals.differenceMinor, "6000");

    // Nothing was written to the order: its lines, total and stock are as placed.
    const d = await detail(order);
    assert.equal(d.edits.length, 0);
    assert.equal(d.lines.length, 1);
    assert.equal(d.order.currentTotalMinor, order.totalMinor.toString());
    assert.deepEqual(await w.level(w.shop.A.id), stock);

    // Discarding closes it; a closed edit takes no more changes, and a new one can begin.
    await w.ok("POST", edit(session.id) + "/discard", {});
    assert.equal((await w.admin("POST", edit(session.id) + "/variants", { variantId: w.shop.A.id, quantity: 1 })).status, 409);
    assert.equal((await detail(order)).edits.length, 0);
    await begin(order);
    assert.deepEqual(await w.violations(), []);
  });

  test("paid order: an edit adds a line, the balance is collected with a payment link and paid; an edit removes it and the decrease is refunded; stock and ledgers balance", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: "e2e@example.com" });
    const startA = await w.level(w.shop.A.id);
    assert.equal(order.financialStatus, "paid");

    // ---- an increase ----
    const s1 = await begin(order);
    const added = await w.ok("POST", edit(s1.id) + "/variants", { variantId: w.shop.A.id, quantity: 2 }, 201);
    const committed = await w.ok("POST", edit(s1.id) + "/commit", { notifyCustomer: true, staffNote: "Customer asked for two more", collectBalance: "payment_link", by: "mike" }, 201);
    assert.equal(committed.balance.kind, "owed");
    assert.equal(committed.balance.amountMinor, "4000");
    assert.equal(committed.orderEdit.notifyCustomer, true);
    assert.equal(committed.orderEdit.note, "Customer asked for two more");
    assert.match(committed.paymentUrl, /^https:\/\/checkout\.stripe\.test\//);
    assert.equal(committed.refundOffer, undefined);
    const editId = committed.orderEdit.id;
    assert.equal((await w.level(w.shop.A.id)).committed, startA.committed + 2, "stock is committed on commit");

    // The payment link is a Checkout session for exactly the amount owed, that names the order and the edit.
    const link = [...w.stripe.sessions.values()].find((s) => (s.params.metadata as Json | undefined)?.order_edit_id === editId)!;
    assert.deepEqual((link.params.line_items as Json[]).map((l) => l.price_data.unit_amount), [4000]);
    assert.equal((link.params.metadata as Json).order_id, order.id);
    assert.equal(link.params.customer_email, "e2e@example.com");

    let d = await detail(order);
    assert.equal(d.order.currentTotalMinor, (order.totalMinor + 4000n).toString());
    assert.equal(d.order.amountOwedMinor, "4000");
    assert.deepEqual(d.edits[0].balanceMinor, "4000");
    assert.deepEqual((await w.events("orders/edited")).at(-1)!.order_edit.notify_customer, true);
    assert.ok((await w.events("orders/updated")).length >= 1);

    // The customer pays the link: Stripe's event settles it, once, however often it is delivered.
    const sessionId = [...w.stripe.sessions.entries()].find(([, s]) => s === link)![0];
    const paid = stripeEvent("checkout.session.completed", {
      id: sessionId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete", amount_total: 4000, currency: "cad", payment_intent: "pi_test_edit_1",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    d = await detail(order);
    assert.equal(d.order.amountOwedMinor, "0");
    assert.equal(d.order.totals.capturedMinor, (order.totalMinor + 4000n).toString());
    assert.deepEqual(d.paymentTransactions.map((p: Json) => [p.kind, p.amountMinor]), [["sale", order.totalMinor.toString()], ["sale", "4000"]]);
    assert.equal(d.edits[0].paidMinor, "4000");
    assert.deepEqual(await w.violations(), []);

    // ---- a decrease: take one of the two original units off ----
    const startB = await w.level(w.shop.B.id);
    const s2 = await begin(order);
    const bLine = await lineOf(order.id, w.shop.B.id);
    const removed = await w.ok("PUT", `${edit(s2.id)}/line-items/${bLine}/quantity`, { quantity: 1 });
    assert.equal(removed.calculatedOrder.balance.kind, "refundable");
    assert.equal(removed.calculatedOrder.balance.amountMinor, "1000");
    const second = await w.ok("POST", edit(s2.id) + "/commit", { staffNote: "Changed their mind" }, 201);
    assert.equal(second.balance.kind, "refundable");
    assert.deepEqual(second.refundOffer, { amountMinor: "1000", unrefundableMinor: "0", path: `/orders/${order.id}/refunds` });
    assert.equal((await w.level(w.shop.B.id)).committed, startB.committed - 1, "the stock is given back");
    assert.equal((await detail(order)).order.amountOwedMinor, "0");

    // The offered refund goes through the existing refund, and Stripe's event books it.
    const refund = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ amountMinor: 1000, reason: "Order edit" }),
    });
    assert.equal(refund.status, 201, await refund.clone().text());
    const refundId = ((await refund.json()) as Json).refund.id as string;
    const call = w.stripe.refundCalls.at(-1)!;
    // With no tax credit earmarking a payment, Stripe refunds the newest edit payment first.
    assert.equal(call.params.payment_intent, "pi_test_edit_1");
    assert.equal(call.id, refundId);
    const refundedEvent = stripeEvent("charge.refunded", chargeObject({ paymentIntent: call.params.payment_intent, amountRefunded: 1000, orgId: w.shop.orgId, refunds: [{ id: refundId, amount: 1000, reason: "requested_by_customer", created: 1_800_000_500, metadata: call.params.metadata as Record<string, string> }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, refundedEvent)).status, 200);
    d = await detail(order);
    assert.equal(d.order.totals.refundedMinor, "1000");
    assert.equal(d.order.currentTotalMinor, (order.totalMinor + 3000n).toString());
    assert.equal(d.order.amountOwedMinor, "0");
    assert.deepEqual(d.edits.map((e: Json) => e.balanceMinor), ["4000", "-1000"]);
    assert.deepEqual(d.lines.map((l: Json) => [l.variantId === w.shop.A.id ? "A" : "B", l.quantity]).sort(), [["A", 2], ["B", 1]]);
    assert.deepEqual(await w.violations(), [], "the money and stock ledgers balance");
  });

  test("a custom item holds no stock, a fixed discount is capped at the line, mark as paid records who took the money", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const stock = await w.level(w.shop.B.id);
    const s = await begin(order);
    const custom = await w.ok("POST", edit(s.id) + "/custom-items", { title: "Gift wrapping", price: { amount: "7.50", currencyCode: "CAD" }, quantity: 2, requiresShipping: false }, 201);
    assert.equal(custom.calculatedOrder.totals.differenceMinor, "1500");
    const capped = await w.ok("POST", `${edit(s.id)}/line-items/${custom.addedLineId}/discounts`, { discount: { description: "Free wrap", fixedValue: { amount: "99.00", currencyCode: "CAD" } } }, 201);
    assert.equal(capped.calculatedOrder.totals.differenceMinor, "0", "a discount cannot take more than the line costs");
    await w.ok("DELETE", `${edit(s.id)}/discounts/${capped.addedDiscountId}`, undefined);
    const done = await w.ok("POST", edit(s.id) + "/commit", { by: "ann" }, 201);
    assert.equal(done.balance.amountMinor, "1500");
    assert.equal(done.paymentUrl, null);
    assert.deepEqual(await w.level(w.shop.B.id), stock, "a custom item moves no stock");
    const [line] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.productTitle, "Gift wrapping"), eq(orderLines.orderId, order.id)));
    assert.equal(line.variantId, null);
    assert.equal(line.requiresShipping, false);

    const paid = await w.ok("POST", `/order-edits/${done.orderEdit.id}/mark-paid`, { by: "ann at the counter" });
    assert.equal(paid.paidMinor, "1500");
    assert.equal(paid.orderEdit.paidBy, "ann at the counter");
    const d = await detail(order);
    assert.equal(d.order.amountOwedMinor, "0");
    assert.equal(d.order.totals.capturedMinor, (order.totalMinor + 1500n).toString());
    assert.equal((await w.admin("POST", `/order-edits/${done.orderEdit.id}/mark-paid`, {})).status, 409, "nothing is owed any more");
    assert.deepEqual(await w.violations(), []);
  });

  test("a discount an edit gave a line is kept: a later edit starts from it, and a quantity change scales it", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 4 }]);
    const line = await lineOf(order.id, w.shop.B.id);
    const s1 = await begin(order);
    await w.ok("POST", `${edit(s1.id)}/line-items/${line}/discounts`, { discount: { description: "Sorry for the wait", percentValue: 25 } }, 201);
    const c1 = await w.ok("POST", edit(s1.id) + "/commit", {}, 201);
    assert.equal(c1.balance.kind, "refundable");
    assert.equal(c1.balance.amountMinor, "1000");
    const s2 = await begin(order);
    assert.equal(s2.totals.differenceMinor, "0", "beginning again does not change the total");
    assert.equal(s2.lines[0].discount.kind, "fixed");
    await w.ok("DELETE", `${edit(s2.id)}/discounts/${s2.lines[0].discount.id}`, undefined);
    const c2 = await w.ok("POST", edit(s2.id) + "/commit", {}, 201);
    assert.equal(c2.totals.differenceMinor, "1000");
    // The one-step edit scales a stored edit discount with the quantity too.
    const s3 = await begin(order);
    await w.ok("POST", `${edit(s3.id)}/line-items/${line}/discounts`, { discount: { description: "Again", fixedValue: { amount: "10.00" } } }, 201);
    await w.ok("POST", edit(s3.id) + "/commit", {}, 201);
    const one = await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: line, quantity: 2 }] }, 201);
    // 4 units at 1000 with 1000 off is 3000; 2 units carry half the discount (500): 1500. The net falls by 1500.
    assert.equal(one.edit.priceDifferenceMinor, "-1500");
    assert.deepEqual(await w.violations(), []);
  });

  test("a governed discount update keeps its application and line, requotes once and replays without rewriting", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const lineId = await lineOf(order.id, w.shop.B.id);
    const { id } = await begin(order);
    const { addedDiscountId: discountId } = await w.ok("POST", `${edit(id)}/line-items/${lineId}/discounts`, { description: "Promo", percentValue: 20 }, 201);
    const orgId = w.shop.orgId;
    const read = async () => (await getSession(w.db, orgId, id)).session;
    const before = await read();
    const actor = { kind: "person", id: "admin-token", role: "owner", display: "Owner", orgId } as const;
    const apply = (discount: Json, idempotencyKey = crypto.randomUUID()) => governed(w.runtime, {
      action: "cm.order_edit.update_discount", params: { id, discountId, body: { discount } }, actor, idempotencyKey,
    });
    await assert.rejects(apply({ fixedValue: { amount: "3.50", currencyCode: "USD" } }), { status: 400 });
    await assert.rejects(apply({ fixedValue: { amount: "3.50" }, percentValue: 20 }), { status: 400, field: ["discount"] });
    await assert.rejects(apply({ fixedValue: { amount: "0.00", currencyCode: "CAD" } }), { status: 400, field: ["discount", "fixedValue", "amount"] });
    await assert.rejects(apply({ percentValue: 0.001 }), { status: 400, field: ["discount", "percentValue"] });
    await assert.rejects(apply({ description: "No amount" }), { status: 400, field: ["discount"] });
    assert.deepEqual(await read(), before);

    const key = crypto.randomUUID();
    const fixed = { description: null, fixedValue: { amount: "3.50", currencyCode: "CAD" } };
    const first = await apply(fixed, key);
    assert.equal(first.kind, "executed");
    assert.equal(first.result.status, 200);
    const body = first.result.body as Json;
    assert.equal(body.updatedDiscountId, discountId);
    assert.equal(body.calculatedOrder.totals.differenceMinor, "-350");
    assert.equal((await apply(fixed, key)).request.id, first.request.id);
    const saved = await read();
    assert.equal(saved.version, before.version + 1);
    assert.deepEqual(saved.discounts, [{ id: discountId, lineId, kind: "fixed", amountMinor: "350", description: "Promo" }]);
    assert.equal((await detail(order)).order.currentTotalMinor, order.totalMinor.toString());

    await apply({ description: "New rate", percentValue: 12.5 });
    assert.deepEqual((await read()).discounts, [{ id: discountId, lineId, kind: "percent", basisPoints: 1250, description: "New rate" }]);
    const done = await w.ok("POST", edit(id) + "/commit", {}, 201);
    assert.equal(done.totals.differenceMinor, "-250");
    await assert.rejects(apply({ percentValue: 10 }), { status: 409, field: ["id"] });

    const next = await begin(order);
    const carried = next.lines[0].discount;
    assert.equal(carried.carried, true);
    const replace = (application: string) => withTx(w.db, (tx) =>
      updateDiscount(tx, orgId, next.id, application, updateDiscountInput({ percentValue: 10 }), new Date()));
    await assert.rejects(replace(discountId), { status: 404, field: ["discountApplicationId"] });
    const changed = await replace(carried.id);
    assert.deepEqual(changed.session.discounts, [
      { id: carried.id, lineId, kind: "percent", basisPoints: 1000, description: carried.description },
    ], "updating a discount from the prior edit makes it a staged change on this edit");
    assert.deepEqual(await w.violations(), []);
  });

  test("an update waiting for removal under the edit lock cannot revive the discount", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { id } = await begin(order);
    const lineId = await lineOf(order.id, w.shop.B.id);
    const { addedDiscountId: discountId } = await w.ok("POST", `${edit(id)}/line-items/${lineId}/discounts`, { description: "Promo", percentValue: 20 }, 201);
    const orgId = w.shop.orgId;
    const before = (await getSession(w.db, orgId, id)).session;
    let pending!: Promise<void>;
    await withTx(w.db, async (tx) => {
      await removeDiscount(tx, orgId, id, discountId, new Date());
      pending = assert.rejects(
        withTx(w.db, (other) => updateDiscount(other, orgId, id, discountId, updateDiscountInput({ percentValue: 15 }), new Date())),
        { status: 404, field: ["discountApplicationId"] },
      );
      // Commit only once PostgreSQL confirms that the second writer is waiting on this transaction.
      const deadline = Date.now() + 3000;
      while (!(await tx.execute(sql`select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))`)).rowCount) {
        assert.ok(Date.now() < deadline, "discount update did not wait for removal");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    });
    await pending;
    const after = (await getSession(w.db, orgId, id)).session;
    assert.equal(after.version, before.version + 1);
    assert.deepEqual(after.discounts, []);
  });

  test("refusals name the field in Shopify's userErrors shape", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const line = await lineOf(order.id, w.shop.B.id);
    const s = await begin(order);
    const again = await w.admin("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" });
    assert.equal(again.status, 409);
    assert.match(again.json.error, /already being edited by mike/);
    assert.deepEqual(again.json.userErrors[0].code, "INVALID");

    const dup = await w.admin("POST", edit(s.id) + "/variants", { variantId: w.shop.B.id, quantity: 1 });
    assert.equal(dup.status, 409);
    assert.deepEqual(dup.json.userErrors[0].field, ["variantId"]);
    assert.equal((await w.admin("POST", edit(s.id) + "/variants", { variantId: w.shop.B.id, quantity: 1, allowDuplicates: true })).status, 201);
    const missing = await w.admin("POST", edit(s.id) + "/variants", { variantId: crypto.randomUUID(), quantity: 1 });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.userErrors[0].code, "NOT_FOUND");
    assert.equal((await w.admin("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 0 })).status, 400);
    assert.equal((await w.admin("PUT", `${edit(s.id)}/line-items/${crypto.randomUUID()}/quantity`, { quantity: 1 })).status, 404);
    assert.equal((await w.admin("POST", `${edit(s.id)}/line-items/${line}/discounts`, { discount: { description: "x", percentValue: 101 } })).status, 400);
    assert.equal((await w.admin("POST", `${edit(s.id)}/line-items/${line}/discounts`, { discount: { description: "x" } })).status, 400, "one of the two values");
    await w.ok("POST", `${edit(s.id)}/line-items/${line}/discounts`, { discount: { description: "ok", percentValue: 5 } }, 201);
    assert.equal((await w.admin("POST", `${edit(s.id)}/line-items/${line}/discounts`, { discount: { description: "twice", percentValue: 5 } })).status, 409);
    assert.equal((await w.admin("POST", edit(s.id) + "/custom-items", { title: "x", price: { amount: "-1" }, quantity: 1 })).status, 400);
    assert.equal((await w.admin("POST", edit(s.id) + "/commit", { collectBalance: "later", notifyCustomer: "yes" })).status, 400);
    assert.equal((await w.admin("GET", edit(crypto.randomUUID()))).status, 404);
    await w.ok("POST", edit(s.id) + "/discard", {});

    // Shipped units cannot be taken away; a cancelled order cannot be edited; nothing to change is refused.
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: line, quantity: 2 }] }, 201);
    const s2 = await begin(order);
    const below = await w.admin("PUT", `${edit(s2.id)}/line-items/${line}/quantity`, { quantity: 1 });
    assert.equal(below.status, 409);
    assert.match(below.json.error, /has shipped/);
    assert.equal((await w.admin("POST", edit(s2.id) + "/commit", {})).status, 400, "nothing changed");
    await w.ok("POST", edit(s2.id) + "/discard", {});
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${other.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.equal((await w.admin("POST", `/orders/${other.number}/edit-sessions`, { by: "mike" })).status, 409);
    assert.equal((await w.admin("POST", `/orders/99999/edit-sessions`, {})).status, 404);
  });

  test("an agent's commit waits for a person and changes nothing until it is approved; staging does not wait", async () => {
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    const agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const started = await w.admin("POST", `/orders/${order.number}/edit-sessions`, { by: "bot" }, agent);
    assert.equal(started.status, 201, JSON.stringify(started.json));
    const id = started.json.calculatedOrder.id;
    assert.equal((await w.admin("POST", edit(id) + "/variants", { variantId: w.shop.A.id, quantity: 1 }, agent)).status, 201);
    const waiting = await w.admin("POST", edit(id) + "/commit", { by: "bot" }, agent);
    assert.equal(waiting.status, 202);
    assert.equal(waiting.json.status, "pending_approval");
    assert.equal((await detail(order)).edits.length, 0);
    const [request] = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.order_edit.commit"), eq(govRequests.status, "pending")));
    assert.equal(request.status, "pending");
    assert.equal((request.params as Record<string, unknown>).balanceMinor, 2000, "the request records what the commit settles, so a rule can read it");
    const approved = await w.admin("POST", `/approvals/${request.id}/approve`, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const d = await detail(order);
    assert.equal(d.edits.length, 1);
    assert.equal(d.order.amountOwedMinor, "2000");
  });

  test("a payment link needs a Stripe key and an amount owed; a second link replaces the first", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const s = await begin(order);
    await w.ok("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", edit(s.id) + "/commit", { collectBalance: "later" }, 201);
    assert.equal(done.paymentUrl, null);
    const first = await w.ok("POST", `/order-edits/${done.orderEdit.id}/payment-link`, {}, 201);
    const second = await w.ok("POST", `/order-edits/${done.orderEdit.id}/payment-link`, {}, 201);
    assert.notEqual(first.paymentUrl, second.paymentUrl);
    const [row] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, done.orderEdit.id)));
    assert.equal(row.paymentUrl, second.paymentUrl);
    const invoices = (await w.events("orders/edited")).filter(e => e.order_edit.id === row.id && e.order_edit.payment_link);
    assert.deepEqual(invoices.map(e => e.order_edit.balance_minor), ["2000", "2000"]);
    assert.notEqual(invoices[0].order_edit.session_digest, invoices[1].order_edit.session_digest);
    assert.ok(!JSON.stringify(invoices).includes(second.paymentUrl));
    // Nothing owed, no link.
    const settled = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const s2 = await begin(settled);
    await w.ok("POST", edit(s2.id) + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    const c2 = await w.ok("POST", edit(s2.id) + "/commit", {}, 201);
    await w.ok("POST", `/order-edits/${c2.orderEdit.id}/mark-paid`, {});
    assert.equal((await w.admin("POST", `/order-edits/${c2.orderEdit.id}/payment-link`, {})).status, 409);
    assert.equal((await w.admin("POST", `/order-edits/${crypto.randomUUID()}/payment-link`, {})).status, 404);
    const [o] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, settled.id)));
    assert.equal(o.status, "open");
    assert.deepEqual(await w.violations(), []);
  });
});
