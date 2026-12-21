// Runs the merchant actions through governance and sends their committed events to the recording mail transport.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomBytes } from "node:crypto";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { settleBackgroundEmails, deliverEmails } from "./deliver.ts";

describe("merchant notifications", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("notices"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });
  const flush = async () => { await settleBackgroundEmails(); await deliverEmails(w.db, w.email); };
  const messages = (address: string | null, subject: RegExp) => w.mailbox.sent.filter(m => address !== null && m.to === address && subject.test(m.subject));

  test("a new order queues a separate alert for each configured staff address", async () => {
    const staff = ["owner@shop.test", "warehouse@shop.test"];
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses=$2 where org_id=$1", [w.shop.orgId, staff]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await flush();
    await flush();
    for (const to of staff) {
      const sent = messages(to, /New order/);
      assert.equal(sent.length, 1);
      assert.ok(sent[0].text.includes(`#${order.number}`));
    }
    assert.equal(messages(order.email, /confirmed/).length, 1);
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses='{}' where org_id=$1", [w.shop.orgId]);
  });

  test("cancellation and receiving a return each notify the affected customer", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "staff" });
    await flush();
    assert.equal(messages(order.email, /cancelled/).length, 1);
    const returned = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, returned.id]);
    const ret = (await w.ok("POST", `/orders/${returned.number}/returns`, {returnLineItems: [{lineItemId: line.id, quantity: 1, returnReason: "OTHER"}]}, 201)).return;
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{returnLineItemId: ret.returnLineItems[0].id, quantity: 1}] });
    await flush();
    assert.equal(messages(returned.email, /Return received/).length, 1);
  });

  test("the customer receives the draft payment link once and the pickup notice on transition", async () => {
    const email = "invoice@example.test";
    const d = (await w.ok("POST", "/draft-orders", {email, lines: [{variantId: w.shop.B.id, quantity: 1}]}, 201)).draftOrder;
    const complete = () => w.ok("POST", `/draft-orders/${d.id}/complete`, {expectedVersion: d.version}, 201);
    const done = await complete();
    await complete();
    await flush();
    assert.equal(messages(email, /Invoice/).length, 1);
    assert.ok(messages(email, /Invoice/)[0].text.includes(done.paymentUrl));
    const order = await w.place([{variant: w.shop.B, quantity: 1}]);
    const f = (await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201)).fulfillment;
    for (const expectedVersion of [f.version, f.version + 1]) {
      await w.ok("PATCH", `/fulfillments/${f.id}`, {expectedVersion, shipmentStatus: "READY_FOR_PICKUP", notifyCustomer: true});
    }
    await flush();
    assert.equal(messages(order.email, /ready for pickup/).length, 1);
  });

  test("the gift card code reaches its recipient once after retry and stays out of durable event and approval data", async () => {
    const order = await w.place([{variant: w.shop.B, quantity: 1}]);
    await flush();
    const code = randomBytes(10).toString("hex").toUpperCase();
    w.email.transport = { name: "recording", async send() { throw new Error(code); } };
    const issue = () => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/gift-cards`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "idempotency-key": "gift-recipient-retry", "content-type": "application/json" },
      body: JSON.stringify({ initialValue: "25.00", recipientAttributes: { id: order.customerId }, code }),
    });
    const first = await issue();
    assert.equal(first.status, 201);
    const response = await first.json();
    const again = await issue();
    assert.equal(again.status, 201);
    assert.deepEqual(await again.json(), response);
    assert.equal(response.giftCardCode, undefined);
    const clock = new Date(Date.now() + 1000);
    await settleBackgroundEmails();
    w.email.transport = w.mailbox;
    const state = await w.t.pool.query("select attempts, last_error, delivered_at from base.cm__outbox where org_id=$1 and topic='gift_cards/create' and email_recipient=$2", [w.shop.orgId, order.customerId]);
    assert.equal(state.rows[0].attempts, 1);
    assert.equal(state.rows[0].delivered_at, null);
    assert.equal(state.rows[0].last_error, "Gift card email delivery failed");
    const stored = async () => {
      const {rows} = await w.t.pool.query("select to_jsonb(o) as data from base.cm__outbox o where org_id=$1 union all select to_jsonb(g) from base.cm__gov_requests g where org_id=$1", [w.shop.orgId]);
      return JSON.stringify(rows);
    };
    assert.ok(!(await stored()).includes(code));
    await deliverEmails(w.db, w.email, {now: new Date(+clock + 61_000)});
    await flush();
    const gift = messages(order.email, /gift card/i);
    assert.equal(gift.length, 1);
    assert.ok(gift[0].text.includes(code));
    assert.ok(!gift[0].subject.includes(code));
    assert.ok(!(await stored()).includes(code));
    const made = await w.ok("POST", "/gift-cards", {initialValue: "10.00", customerId: order.customerId}, 201);
    assert.equal(made.giftCardCode, undefined);
    await settleBackgroundEmails();
    const generated = messages(order.email, /gift card/i).at(-1)?.text.match(/Gift card code: ([A-Z2-9-]+)/)?.[1];
    assert.ok(generated);
    const balance = await w.ok("POST", "/gift-cards/balance", {code: generated});
    assert.equal(balance.giftCard.id, made.giftCard.id);
    assert.ok(!(await stored()).includes(generated));
  });
});
