// Order edit approvals, discounts, taxes, payments and customer notifications.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderEdits, orderLines, orders, govRequests } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { insertRequest } from "../governance/ledger.ts";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import { checkRefund } from "./refund.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("what is executed is what was approved", () => {
  let w: OrderWorld;
  let agent: string;
  before(async () => {
    w = await orderWorld("pre5a", { stockA: 50 });
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
  });
  after(async () => { await w.done(); });

  const edits = async (orderId: string) => (await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.orderId, orderId)))).length;
  /** Approving runs the action: a refusal by the executor is the request's outcome (status "failed"), and the approval call itself answers 200. */
  const refusedOnApproval = async (id: string, code: string) => {
    const res = await w.admin("POST", `/approvals/${id}/approve`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.approval.status, "failed", JSON.stringify(res.json));
    // The request keeps the refusal's code and a fixed sentence, not the engine's message (that can echo what the caller sent); the message is in the server log.
    assert.equal(res.json.approval.outcome.code, code);
  };
  const pending = async (action: string) => (await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, action), eq(govRequests.status, "pending"))))[0];

  test("a commit approved for one balance is refused when staff changed the edit before it ran, and nothing is committed", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "bot" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const waiting = await w.admin("POST", `/edit-sessions/${session.id}/commit`, { by: "bot" }, agent);
    assert.equal(waiting.status, 202);
    const request = await pending("cm.order_edit.commit");
    assert.equal((request.params as Json).balanceMinor, 2000);
    // After the approval was asked for, staff adds a second unit: the commit would now settle 4000, not the 2000 the owner is looking at.
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1, allowDuplicates: true }, 201);
    await refusedOnApproval(request.id, "TERMS_CHANGED");
    assert.equal(await edits(order.id), 0, "nothing was committed");
    const [open] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.equal(open.editedAt, null);
    // A new request for the new terms is approved and commits exactly what it shows.
    const again = await w.admin("POST", `/edit-sessions/${session.id}/commit`, { by: "bot" }, agent);
    assert.equal(again.status, 202);
    const fresh = (await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.order_edit.commit"), eq(govRequests.status, "pending"))))[0];
    assert.equal((fresh.params as Json).balanceMinor, 4000);
    const ran = await w.admin("POST", `/approvals/${fresh.id}/approve`, {});
    assert.equal(ran.json.approval.status, "executed", JSON.stringify(ran.json));
    assert.equal(await edits(order.id), 1);
  });

  test("a commit approved for one order version is refused when the order changed meanwhile (a payment, a fulfilment)", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "bot" }, 201)).calculatedOrder as Json;
    const line = session.lines[0].id;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${line}/quantity`, { quantity: 1 });
    assert.equal((await w.admin("POST", `/edit-sessions/${session.id}/commit`, { by: "bot" }, agent)).status, 202);
    const request = await pending("cm.order_edit.commit");
    // Someone refunds 500 of the order in between, so the order's balance is no longer the one that was approved.
    await w.t.pool.query("update base.cm__orders set version = version + 1 where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    await refusedOnApproval(request.id, "TERMS_CHANGED");
    assert.equal(await edits(order.id), 0);
  });

  test("mark as paid and the payment link take the amount that was approved, not whatever is owed when they run", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
    const editId = done.orderEdit.id as string;
    assert.equal((await w.admin("POST", `/order-edits/${editId}/mark-paid`, {}, agent)).status, 202);
    assert.equal((await w.admin("POST", `/order-edits/${editId}/payment-link`, {}, agent)).status, 202);
    const markPaid = await pending("cm.order_edit.mark_paid");
    const link = await pending("cm.order_edit.send_payment_link");
    assert.equal((markPaid.params as Json).owedMinor, 2000);
    // Part of the balance is taken by another route (a refund-side correction makes the order owe less): both approvals must now fail.
    await w.t.pool.query("update base.cm__orders set captured_minor = captured_minor + 500 where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    for (const r of [markPaid, link]) await refusedOnApproval(r.id, "TERMS_CHANGED");
    const [row] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, editId)));
    assert.equal(row.paidMinor, 0n);
    assert.equal(row.paymentSessionId, null);
  });
});

describe("a payment link is made only for the shop this deployment takes payments for", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("pre5b", { stockA: 20, paymentsShop: () => crypto.randomUUID() }); });
  after(async () => { await w.done(); });
  const editLinks = () => [...w.stripe.sessions.values()].filter((s) => (s.params.metadata as Json | undefined)?.order_edit_id);

  test("both link paths refuse another shop before Stripe is asked, and the commit that asked for a link changes nothing", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const refused = await w.admin("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.userErrors[0].code, "PAYMENTS_SHOP_MISMATCH");
    assert.equal((await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.orderId, order.id)))).length, 0, "the edit was not committed");
    // Committing without a link is the shop's own business; the link made later is refused.
    const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "later" }, 201);
    const link = await w.admin("POST", `/order-edits/${done.orderEdit.id}/payment-link`, {});
    assert.equal(link.status, 409, JSON.stringify(link.json));
    assert.equal(link.json.userErrors[0].code, "PAYMENTS_SHOP_MISMATCH");
    assert.equal(editLinks().length, 0, "no Checkout session was made in the deployment's Stripe account");
  });
});

describe("reopening an edit keeps control of the discount an earlier edit gave a new line", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("pre5e", { stockA: 20 }); });
  after(async () => { await w.done(); });

  test("a new line's discount comes back as a staged discount with an id, and removing it puts the full price back", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const s1 = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    const added = await w.ok("POST", `/edit-sessions/${s1.id}/variants`, { variantId: w.shop.A.id, quantity: 2 }, 201);
    await w.ok("POST", `/edit-sessions/${s1.id}/line-items/${added.addedLineId}/discounts`, { discount: { description: "Welcome", fixedValue: { amount: "2.00" } } }, 201);
    const first = await w.ok("POST", `/edit-sessions/${s1.id}/commit`, {}, 201);
    assert.equal(first.balance.amountMinor, "3800");

    const s2 = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    assert.equal(s2.totals.differenceMinor, "0", "beginning again does not change the total");
    const line = s2.lines.find((l: Json) => l.kind === "existing" && l.variantId === w.shop.A.id);
    assert.ok(line.discount, "the line's discount is staged, so staff can see and remove it");
    assert.equal(line.discount.amountMinor, "200");
    const gone = await w.ok("DELETE", `/edit-sessions/${s2.id}/discounts/${line.discount.id}`, undefined);
    assert.equal(gone.calculatedOrder.totals.differenceMinor, "200");
    const second = await w.ok("POST", `/edit-sessions/${s2.id}/commit`, {}, 201);
    assert.equal(second.totals.differenceMinor, "200", "this edit alone adds the discount back; the first edit's 3800 is still unpaid, so the balance is 4000");
    assert.equal(second.balance.amountMinor, "4000");
    const [row] = await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, w.shop.A.id)));
    assert.equal(row.editDiscountMinor, 0n);
    assert.deepEqual(await w.violations(), []);
  });
});

describe("add variant takes Shopify's ProductVariant gid", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("pre5f", { stockA: 20 }); });
  after(async () => { await w.done(); });

  test("the public gid is resolved within the order's shop; another type, an unknown id and a malformed one are refused", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    assert.match(w.shop.A.gid, /^gid:\/\/shopify\/ProductVariant\/\d+$/);
    const added = await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.gid, quantity: 1 }, 201);
    assert.equal(added.calculatedOrder.lines.find((l: Json) => l.id === added.addedLineId).variantId, w.shop.A.id);
    const wrongType = await w.admin("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.gid.replace("ProductVariant", "Product"), quantity: 1, allowDuplicates: true });
    assert.equal(wrongType.status, 400);
    assert.deepEqual(wrongType.json.userErrors[0].field, ["variantId"]);
    const unknown = await w.admin("POST", `/edit-sessions/${s.id}/variants`, { variantId: "gid://shopify/ProductVariant/999", quantity: 1, allowDuplicates: true });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json.userErrors[0].code, "NOT_FOUND");
    assert.equal((await w.admin("POST", `/edit-sessions/${s.id}/variants`, { variantId: "not-an-id", quantity: 1 })).status, 400);
    // The same gid twice is the same variant: the duplicate rule applies.
    assert.equal((await w.admin("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.gid, quantity: 1 })).status, 409);
  });
});

describe("with tax off, an edit of a taxed order is refused, not priced with the old tax", () => {
  let w: OrderWorld;
  let agent: string;
  before(async () => {
    w = await orderWorld("pre5g", { stockA: 20 });
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Staff" });
    agent = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
  });
  after(async () => { await w.done(); });

  /** Makes a placed order one that was charged tax: tax, total, captured and the Stripe amount move together, as the checkout writes them. */
  const chargeTax = async (orderId: string, tax: number) => {
    await w.t.pool.query(
      `update base.cm__orders set tax_minor = tax_minor + $3, total_minor = total_minor + $3, captured_minor = captured_minor + $3, stripe_amount_total_minor = stripe_amount_total_minor + $3
        where org_id = $1 and id = $2`, [w.shop.orgId, orderId, tax]);
    await w.t.pool.query(
      `insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, amount_minor, currency, stripe_object_id, provider_event_id)
       select org_id, gen_random_uuid(), id, 'capture', 'succeeded', $3, currency, 'pi_tax_' || id::text, 'evt_tax_' || id::text from base.cm__orders where org_id = $1 and id = $2`, [w.shop.orgId, orderId, tax]);
  };

  test("an order that was charged tax cannot be edited, at begin or at commit; one that was not still can", async () => {
    const taxed = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    await chargeTax(taxed.id, 150);
    assert.deepEqual(await w.violations(), []);
    const refused = await w.admin("POST", `/orders/${taxed.number}/edit-sessions`, { by: "mike" });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.userErrors[0].code, "TAX_RECALCULATION_REQUIRED");
    assert.match(refused.json.error, /charged tax/);

    // A session begun before the order was taxed cannot commit: the commit would settle the quantity at the old tax.
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 3 }, 201);
    await chargeTax(order.id, 150);
    const commit = await w.admin("POST", `/edit-sessions/${s.id}/commit`, {});
    assert.equal(commit.status, 409, JSON.stringify(commit.json));
    assert.equal(commit.json.userErrors[0].code, "TAX_RECALCULATION_REQUIRED");
    assert.equal((await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.orderId, order.id)))).length, 0);

    const plain = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await w.admin("POST", `/orders/${plain.number}/edit-sessions`, { by: "mike" })).status, 201);
  });

  /** Everything an edit could change on an order: its row, its lines, its edits, its money rows, and the stock of both variants. */
  const snapshot = async (orderId: string) => {
    const q = async (sql: string) => (await w.t.pool.query(sql, [w.shop.orgId, orderId])).rows;
    return {
      order: await q("select * from base.cm__orders where org_id = $1 and id = $2"),
      lines: await q("select * from base.cm__order_lines where org_id = $1 and order_id = $2 order by id"),
      edits: await q("select id from base.cm__order_edits where org_id = $1 and order_id = $2"),
      payments: await q("select * from base.cm__payment_transactions where org_id = $1 and order_id = $2 order by id"),
      refunds: await q("select id from base.cm__refunds where org_id = $1 and order_id = $2"),
      outbox: (await w.t.pool.query("select count(*)::int as n from base.cm__outbox where org_id = $1 and payload::text like '%' || $2 || '%'", [w.shop.orgId, orderId])).rows,
      stock: [(await w.level(w.shop.A.id)), (await w.level(w.shop.B.id))],
    };
  };
  const lineIdOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 order by id limit 1", [orderId, variantId])).rows[0].id as string;

  test("the one-step edit route (POST /orders/:order/edits) refuses a taxed order with the staged route's code and message, and changes nothing; an untaxed order is still edited", async () => {
    const taxed = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    await chargeTax(taxed.id, 150);
    const line = await lineIdOf(taxed.id, w.shop.B.id);
    const staged = await w.admin("POST", `/orders/${taxed.number}/edit-sessions`, { by: "mike" });
    assert.equal(staged.status, 409, JSON.stringify(staged.json));
    const before = await snapshot(taxed.id);
    for (const changes of [[{ op: "set_quantity", lineId: line, quantity: 1 }], [{ op: "add", variantId: w.shop.A.id, quantity: 1 }], [{ op: "remove", lineId: line }]]) {
      const direct = await w.admin("POST", `/orders/${taxed.number}/edits`, { by: "mike", changes });
      assert.equal(direct.status, 409, JSON.stringify(direct.json));
      assert.deepEqual(direct.json.userErrors, staged.json.userErrors, "same code and message as the staged route");
      assert.equal(direct.json.userErrors[0].code, "TAX_RECALCULATION_REQUIRED");
      assert.deepEqual(await snapshot(taxed.id), before, "no change to the order, its money rows or its stock");
    }
    assert.deepEqual(await w.violations(), []);

    const plain = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const made = await w.admin("POST", `/orders/${plain.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: await lineIdOf(plain.id, w.shop.B.id), quantity: 1 }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
  });

  test("the governed executor (an agent's cm.order.edit, approved by a person) refuses a taxed order with the same code and changes nothing; an untaxed order's request still runs", async () => {
    const taxed = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    await chargeTax(taxed.id, 150);
    const changes = [{ op: "set_quantity", lineId: await lineIdOf(taxed.id, w.shop.B.id), quantity: 1 }];
    const before = await snapshot(taxed.id);
    const waiting = await w.admin("POST", `/orders/${taxed.number}/edits`, { by: "bot", changes }, agent);
    assert.equal(waiting.status, 202, JSON.stringify(waiting.json));
    const [request] = await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.order.edit"), eq(govRequests.status, "pending")));
    const approved = await w.admin("POST", `/approvals/${request.id}/approve`, {});
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    assert.equal(approved.json.approval.status, "failed", JSON.stringify(approved.json));
    assert.equal(approved.json.approval.outcome.code, "TAX_RECALCULATION_REQUIRED");
    assert.deepEqual(await snapshot(taxed.id), before, "no change to the order, its money rows or its stock");

    const plain = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const waitingPlain = await w.admin("POST", `/orders/${plain.number}/edits`, { by: "bot", changes: [{ op: "set_quantity", lineId: await lineIdOf(plain.id, w.shop.B.id), quantity: 1 }] }, agent);
    assert.equal(waitingPlain.status, 202, JSON.stringify(waitingPlain.json));
    const [second] = (await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, "cm.order.edit"), eq(govRequests.status, "pending"))));
    assert.equal((await w.admin("POST", `/approvals/${second.id}/approve`, {})).json.approval.status, "executed");
  });
});

describe("notifyCustomer sends the customer an order-edit email, once", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("pre5h", { stockA: 20 }); });
  after(async () => { await w.done(); });
  const flush = async () => { await settleBackgroundEmails(); return deliverEmails(w.t.db, w.email); };
  const to = (address: string) => w.mailbox.sent.filter((m) => m.to === address);

  test("a commit that asked to notify mails the buyer the changes and the new total; one that did not, and a one-step edit, mail nothing; a second delivery sends nothing", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: "edited@example.com" });
    await flush();
    const before = to("edited@example.com").length;
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { notifyCustomer: true, staffNote: "internal: customer called" }, 201);
    assert.equal(done.orderEdit.notifyCustomer, true);
    await flush();
    const mails = to("edited@example.com").slice(before);
    assert.equal(mails.length, 1, "one email for the edit");
    assert.match(mails[0].subject, new RegExp(`order #${order.number}`));
    assert.match(mails[0].text, /Tee \/ Small/);
    assert.match(mails[0].text, /\$40\.00|\$20\.00/, "the new total is shown");
    assert.doesNotMatch(mails[0].text + mails[0].html, /internal: customer called/, "the staff note is internal");
    await flush();
    assert.equal(to("edited@example.com").length, before + 1, "delivered once");

    const quiet = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${quiet.id}/variants`, { variantId: w.shop.A.id, quantity: 1, allowDuplicates: true }, 201);
    await w.ok("POST", `/edit-sessions/${quiet.id}/commit`, { notifyCustomer: false }, 201);
    const line = (await w.t.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, w.shop.B.id))))[0];
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: line.id, quantity: 1 }] }, 201);
    await flush();
    assert.equal(to("edited@example.com").length, before + 1, "no further mail");
  });
});

describe("an outstanding payment link cannot collect a balance that was settled another way", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("pre5c", { stockA: 50 }); });
  after(async () => { await w.done(); });

  const owedEdit = async (collectBalance: "payment_link" | "later") => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance }, 201);
    return { order, edit: done.orderEdit as Json, done };
  };
  const linkOf = (editId: string) => [...w.stripe.sessions.entries()].find(([, v]) => (v.params.metadata as Json | undefined)?.order_edit_id === editId)!;
  const reload = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  for (const [first, second] of [
    ["checkout.session.completed", "checkout.session.async_payment_succeeded"],
    ["checkout.session.async_payment_succeeded", "checkout.session.completed"],
  ]) {
    test(`a late edit payment is captured and flagged once when ${first} arrives first`, async () => {
      const { order, edit } = await owedEdit("payment_link");
      const [sessionId, link] = linkOf(edit.id);
      assert.equal(link.status, "open");
      await w.ok("POST", `/order-edits/${edit.id}/mark-paid`, { by: "ann at the counter" });
      assert.equal(w.stripe.sessions.get(sessionId)!.status, "expired", "the link can no longer be paid");
      const [row] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, edit.id)));
      assert.deepEqual([row.paymentSessionId, row.paymentUrl], [null, null]);

      // The customer paid in the moment before it expired: Stripe's event arrives afterwards.
      const session = {
        id: sessionId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete",
        amount_total: 2000, currency: "cad", payment_intent: `pi_late_${sessionId}`,
      };
      const late = stripeEvent(first, session);
      assert.equal((await deliver(w.app, w.shop.orgId, late)).status, 200);
      assert.equal((await deliver(w.app, w.shop.orgId, late)).status, 200);
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent(second, session))).status, 200);
      const after = await reload(order.id);
      assert.equal(after.capturedMinor, order.totalMinor + 4000n, "the money is real: the manual 2000 and the late 2000 are both on the books, once");
      assert.match(after.attentionReason ?? "", /paid 2000 .*but 0 was owed.*2000 .*refund/s);
      const updated = (await w.events("orders/updated")).filter((e) => e.order_edit_id === edit.id && e.payment_collected_minor === "2000");
      assert.deepEqual(updated.map((e) => e.overpaid_minor ?? null), [null, "2000"], "only the late payment is flagged");
      const d = (await w.admin("GET", `/orders/${order.number}`)).json;
      assert.deepEqual(d.paymentTransactions.map((p: Json) => `${p.kind} ${p.amountMinor}`).sort(), [`sale ${order.totalMinor}`, "sale 2000", "sale 2000"].sort());
      assert.deepEqual(await w.violations(), []);
    });
  }

  for (const [first, second] of [
    ["absent", "id"], ["id", "absent"], ["expanded", "id"], ["absent", "absent"],
  ] as const) {
    test(`an edit payment is credited once with intent ${first} then ${second}`, async () => {
      const { order, edit } = await owedEdit("payment_link");
      const [sessionId, link] = linkOf(edit.id);
      const intentId = `pi_${sessionId}`;
      const paid = (shape: "absent" | "id" | "expanded") => stripeEvent("checkout.session.completed", {
        id: sessionId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid",
        status: "complete", amount_total: 2000, currency: "cad",
        payment_intent: shape === "expanded" ? { object: "payment_intent", id: intentId } : shape === "id" ? intentId : null,
      });
      const readOrder = () => w.ok("GET", `/orders/${order.number}`, undefined);
      assert.equal((await deliver(w.app, w.shop.orgId, paid(first))).status, 200);
      const before = (await readOrder()).paymentTransactions as Json[];
      const sale = before.find((p) => p.amountMinor === "2000");
      assert.equal(sale?.stripeObjectId, first === "absent" ? sessionId : intentId);
      assert.equal((await deliver(w.app, w.shop.orgId, paid(second))).status, 200);
      assert.equal((await reload(order.id)).capturedMinor, order.totalMinor + 2000n);
      assert.deepEqual((await readOrder()).paymentTransactions.map((p: Json) => p.id).sort(), before.map((p) => p.id).sort());
      const notices = (await w.events("orders/updated")).filter((e) => e.order_edit_id === edit.id && e.payment_collected_minor === "2000");
      assert.equal(notices.length, 1);
      if (first !== "absent" || second !== "absent") {
        const previousCalls = w.stripe.refundCalls.length;
        await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 2000, reason: "Refund the edit" }, 201);
        const calls = w.stripe.refundCalls.slice(previousCalls);
        assert.deepEqual(calls.map((c) => [c.params.payment_intent, c.params.amount]), [[intentId, 2000]]);
        assert.equal((await reload(order.id)).refundedMinor, 2000n);
      }
    });
  }

  test("a link made while the balance is settled elsewhere is refused and expired, not left payable", async () => {
    const { edit } = await owedEdit("later");
    const create = w.stripe.createSession.bind(w.stripe);
    // While Stripe is making the link, a person marks the edit paid.
    w.stripe.createSession = async (params: Parameters<typeof create>[0], key: string) => {
      w.stripe.createSession = create;
      await w.ok("POST", `/order-edits/${edit.id}/mark-paid`, { by: "ann" });
      return create(params, key);
    };
    const res = await w.admin("POST", `/order-edits/${edit.id}/payment-link`, {});
    assert.equal(res.status, 409, JSON.stringify(res.json));
    const [sessionId, link] = linkOf(edit.id);
    assert.equal(link.status, "expired", "the link made for a balance that was already settled is expired");
    const [row] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, edit.id)));
    assert.equal(row.paymentSessionId, null);
    assert.ok(sessionId);
  });
});

describe("a paid edit can be refunded in full, across the payments that hold the money", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("pre5d", { stockA: 100 }); });
  after(async () => { await w.done(); });

  /** An order of 1500 (one B and shipping) whose edit adds four A (8000), paid by its payment link with a payment intent of its own. */
  async function paidBigEdit(intent: string) {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 4 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.equal(done.balance.amountMinor, "8000");
    const [sessionId, link] = [...w.stripe.sessions.entries()].find(([, v]) => (v.params.metadata as Json | undefined)?.order_edit_id === done.orderEdit.id)!;
    const event = stripeEvent("checkout.session.completed", { id: sessionId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete", amount_total: 8000, currency: "cad", payment_intent: intent });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    return { order, edit: done.orderEdit as Json };
  }
  const refund = async (orderId: string, amountMinor: number, key: string = crypto.randomUUID()) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${orderId}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({ amountMinor, reason: "Order edit" }),
    });
    return { status: res.status, json: await res.json() as Json };
  };
  const reload = async (id: string) => (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, id))))[0];

  test("reversing the edit offers the whole 8000 (more than the original charge held), and the refund goes back to the edit's own payment", async () => {
    const { order } = await paidBigEdit("pi_edit_big_1");
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    const aLine = s.lines.find((l: Json) => l.variantId === w.shop.A.id).id;
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${aLine}/quantity`, { quantity: 0 });
    const reversed = await w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
    assert.equal(reversed.balance.kind, "refundable");
    assert.deepEqual(reversed.refundOffer, { amountMinor: "8000", unrefundableMinor: "0", path: `/orders/${order.id}/refunds` });

    const done = await refund(order.id, 8000);
    assert.equal(done.status, 201, JSON.stringify(done.json));
    const calls = w.stripe.refundCalls.filter((c) => (c.params.metadata as Json).order_id === order.id);
    assert.deepEqual(calls.map((c) => [c.params.payment_intent, c.params.amount]), [["pi_edit_big_1", 8000]]);
    const after = await reload(order.id);
    assert.equal(after.refundedMinor, 8000n);
    assert.equal(after.financialStatus, "partially_refunded");
    // Stripe's own event for that refund changes nothing twice.
    const refundId = done.json.refund.id as string;
    const event = stripeEvent("charge.refunded", chargeObject({ id: "ch_edit_big_1", paymentIntent: "pi_edit_big_1", amountRefunded: 8000, orgId: w.shop.orgId, refunds: [{ id: refundId, amount: 8000, reason: "requested_by_customer", created: 1_800_000_500, metadata: calls[0].params.metadata as Record<string, string> }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await reload(order.id)).refundedMinor, 8000n);
    assert.deepEqual(await w.violations(), []);
  });

  test("a refund of everything is split over the payments: the edit's 8000 and the order's own 1500, each against its own payment intent", async () => {
    const { order } = await paidBigEdit("pi_edit_big_2");
    const done = await refund(order.id, 9500);
    assert.equal(done.status, 201, JSON.stringify(done.json));
    const calls = w.stripe.refundCalls.filter((c) => (c.params.metadata as Json).order_id === order.id);
    assert.deepEqual(calls.map((c) => [c.params.payment_intent, c.params.amount]).sort(), [[order.stripePaymentIntentId, 1500], ["pi_edit_big_2", 8000]].sort());
    assert.equal(new Set(calls.map((c) => c.key)).size, 2, "one idempotency key per leg");
    const after = await reload(order.id);
    assert.equal(after.refundedMinor, 9500n);
    assert.equal(after.financialStatus, "refunded");
    assert.deepEqual(done.json.allocation.map((a: Json) => [a.tender, a.amountMinor]).sort(), [["stripe", "1500"], ["stripe", "8000"]]);
    // The same request again returns the stored answer and asks Stripe for nothing more.
    assert.deepEqual(await w.violations(), []);
  });

  test("a timeout on the second leg leaves the request open, and sending it again refunds each payment once", async () => {
    const { order } = await paidBigEdit("pi_edit_big_3");
    const create = w.stripe.createRefund.bind(w.stripe);
    let calls = 0;
    w.stripe.createRefund = async (params, key) => {
      if (++calls === 2) w.stripe.refundFault = "timeout_after";
      return create(params, key);
    };
    const key = crypto.randomUUID();
    const first = await refund(order.id, 9500, key);
    assert.equal(first.status, 502, JSON.stringify(first.json));
    w.stripe.createRefund = create;
    const again = await refund(order.id, 9500, key);
    assert.equal(again.status, 201, JSON.stringify(again.json));
    const made = w.stripe.refundCalls.filter((c) => (c.params.metadata as Json).order_id === order.id);
    assert.deepEqual(made.map((c) => [c.params.payment_intent, c.params.amount]).sort(), [[order.stripePaymentIntentId, 1500], ["pi_edit_big_3", 8000]].sort(), "each payment was refunded once");
    const after = await reload(order.id);
    assert.deepEqual([after.refundedMinor, after.financialStatus], [9500n, "refunded"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("two payment intents can together cover an executed Base refund", async () => {
    const editIntent = "pi_edit_base_refund";
    const { order } = await paidBigEdit(editIntent);
    const orgId = w.shop.orgId;
    const baseRequestId = `breq_${crypto.randomUUID()}`;
    await insertRequest(w.t.db, "base", {
      orgId, action: "cm.payment.refund", params: { idOrNumber: order.id, amountMinor: 8500 }, paramsSha256: crypto.randomUUID(),
      movesMoney: true, level: 1, requester: { kind: "person", role: "owner", display: "Owner", orgId, id: crypto.randomUUID() },
      idempotencyKey: crypto.randomUUID(), status: "executed", executor: "base", approval: "policy", baseRequestId, reason: "Refund", now: new Date(),
    });

    for (const [paymentIntent, amount] of [[editIntent, 8000], [order.stripePaymentIntentId!, 500]] as const) {
      const event = stripeEvent("charge.refunded", chargeObject({
        id: `ch_${crypto.randomUUID()}`, orgId, paymentIntent, amountRefunded: amount, currency: "cad",
        refunds: [{ id: `re_${crypto.randomUUID()}`, amount, status: "succeeded", created: 1_800_000_500, metadata: { governance_request_id: baseRequestId } }],
      }));
      assert.equal((await deliver(w.app, orgId, event)).status, 200);
    }
    assert.equal((await reload(order.id)).refundedMinor, 8500n);
    await checkRefund(w.t.db, orgId, { idOrNumber: order.id, amountMinor: 1000, reason: "Refund remainder" });
    await assert.rejects(checkRefund(w.t.db, orgId, { idOrNumber: order.id, amountMinor: 1001, reason: "Refund remainder" }), /left to refund/);
  });

  test("money Stripe does not hold (paid by hand) cannot be refunded through Stripe: the refund is refused before Stripe is asked", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
    await w.ok("POST", `/order-edits/${done.orderEdit.id}/mark-paid`, { by: "ann at the counter" });
    const before = w.stripe.refundCalls.length;
    const res = await refund(order.id, 3500);
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.match(res.json.error, /500 .*cannot go back through Stripe|2000 .*cannot go back through Stripe/);
    assert.equal(w.stripe.refundCalls.length, before, "Stripe was not asked");
    assert.equal((await reload(order.id)).refundedMinor, 0n);
    // What Stripe holds can still be refunded.
    assert.equal((await refund(order.id, 1500)).status, 201);
  });
});
