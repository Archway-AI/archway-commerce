// Runs the merchant actions through governance and sends their committed events to the recording mail transport.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomBytes } from "node:crypto";
import { signInCustomer } from "../customer/store.ts";
import type { EmailMessage } from "./transport.ts";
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
    assert.equal(messages(order.email, /was canceled/).length, 1);
    const returned = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, returned.id]);
    const ret = (await w.ok("POST", `/orders/${returned.number}/returns`, {returnLineItems: [{lineItemId: line.id, quantity: 1, returnReason: "OTHER"}]}, 201)).return;
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await flush();
    assert.equal(messages(returned.email, /Return approved/).length, 1);
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{returnLineItemId: ret.returnLineItems[0].id, quantity: 1}] });
    await flush();
    assert.equal(messages(returned.email, /Return approved/).length, 1);
    assert.equal(messages(returned.email, /Return received/).length, 1);
    // An approval retried after the goods arrived must not ask for them again.
    const late = await w.t.pool.query(`insert into base.cm__outbox (org_id, id, topic, payload)
      select org_id, gen_random_uuid(), topic, payload from base.cm__outbox
      where org_id=$1 and topic='returns/approve' and payload->>'order_id'=$2`, [w.shop.orgId, String(returned.legacyId)]);
    assert.equal(late.rowCount, 1);
    await flush();
    assert.equal(messages(returned.email, /Return approved/).length, 1);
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

  test("only the first verified sign-in sends a welcome and the issued credit uses the customer's balance", async () => {
    const to = "account@example.test";
    const signIn = () => w.db.transaction(tx => signInCustomer(tx, w.shop.orgId, to, new Date()));
    const { customer } = await signIn();
    await signIn();
    await w.ok("POST", `/customers/${customer.id}/store-credit/credit`, { creditAmount: { amount: "17.50" } });
    await flush();
    assert.equal(messages(to, /Welcome to/).length, 1);
    assert.match(messages(to, /new store credit/)[0].text, /17\.50/);
  });

  test("a failed staff address retries independently and a disabled low stock template stays silent", async () => {
    const staff = ["team@example.test", " TEAM@example.test ", "desk@example.test"];
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses=$2 where org_id=$1", [w.shop.orgId, staff]);
    const attempts: string[] = [];
    const transport = { name: "recording", async send(message: EmailMessage, key: string) {
      attempts.push(key);
      if (message.to === staff[0] && attempts.length === 1) throw new Error("temporary failure");
      await w.mailbox.send(message);
    } };
    const threshold = (value: number | null) => w.t.pool.query(
      "update base.cm__inventory_levels set low_stock_threshold=$2 where org_id=$1 and variant_id=$3", [w.shop.orgId, value, w.shop.A.id]);
    await threshold(10);
    const deps = { ...w.email, transport, onlyOrgId: w.shop.orgId };
    assert.equal((await deliverEmails(w.db, deps)).failed, 1);
    assert.equal((await deliverEmails(w.db, deps, { now: new Date(Date.now() + 61_000) })).sent, 1);
    assert.equal(attempts.length, 3);
    assert.equal(attempts[0], attempts[2]);
    assert.notEqual(attempts[0], attempts[1]);
    await w.ok("PATCH", "/notifications/staff_low_stock", { enabled: false });
    await threshold(null);
    await threshold(10);
    await flush();
    for (const to of [staff[0], staff[2]]) assert.equal(messages(to, /Low stock alert/).length, 1);
    await threshold(null);
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses='{}' where org_id=$1", [w.shop.orgId]);
  });

  test("a return request notifies staff and customer, then an exchange approval or decline notifies the customer", async () => {
    const to = "returns@example.test";
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses=$2 where org_id=$1", [w.shop.orgId, [to]]);
    for (const exchange of [true, false]) {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
      const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, {
        returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }],
      }, 201);
      if (exchange) {
        // New exchanges are fenced. Exercise delivery with the approval payload from an existing exchange.
        await w.t.pool.query(`insert into base.cm__outbox (org_id, id, topic, payload)
          select org_id, gen_random_uuid(), 'returns/approve',
            payload || '{"status":"OPEN","exchange_line_items":[{"title":"Replacement","quantity":1}]}'::jsonb
          from base.cm__outbox where org_id=$1 and topic='returns/request' and payload->>'order_id'=$2`,
        [w.shop.orgId, String(order.legacyId)]);
      } else await w.ok("POST", `/returns/${ret.id}/decline`, { declineReason: "OTHER", expectedVersion: ret.version });
      await flush();
      assert.equal(messages(order.email, /Return request received/).length, 1);
      assert.equal(messages(order.email, exchange ? /Exchange confirmation/ : /Return request declined/).length, 1);
      if (exchange) assert.match(messages(order.email, /Exchange confirmation/)[0].text, /Replacement/);
      assert.equal(messages(order.email, /Return approved/).length, 0);
    }
    assert.equal(messages(to, /New return request/).length, 2);
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses='{}' where org_id=$1", [w.shop.orgId]);
  });

  test("delayed approval and request messages are suppressed after cancellation", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: false }, 201);
    const [line] = (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id])).rows;
    const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "OTHER" }],
    }, 201);
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/cancel`, {});
    await flush();
    const before = w.mailbox.sent.length;
    // Redeliver both already queued messages after the cancellation has committed.
    const notices = await w.t.pool.query(`insert into base.cm__outbox (org_id, id, topic, payload)
      select org_id, gen_random_uuid(), topic, payload from base.cm__outbox
      where org_id=$1 and topic in ('returns/request','returns/approve') and payload->>'order_id'=$2`,
    [w.shop.orgId, String(order.legacyId)]);
    assert.equal(notices.rowCount, 2);
    const result = await deliverEmails(w.db, w.email);
    assert.equal(result.skipped, 2);
    assert.equal(w.mailbox.sent.length, before);
  });

  test("a manual draft payment triggers a receipt and the draft goes to staff", async () => {
    const to = "drafts@example.test";
    const email = "manual@example.test";
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses=$2 where org_id=$1", [w.shop.orgId, [to]]);
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email, lines: [{ title: "Special order", quantity: 1, priceMinor: 1950 }],
    }, 201);
    const { order } = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, { expectedVersion: draftOrder.version, paymentPending: true }, 201);
    await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    await flush();
    assert.equal(messages(to, /New draft order/).length, 1);
    assert.match(messages(email, /Payment received/)[0].text, /19\.50/);
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses='{}' where org_id=$1", [w.shop.orgId]);
  });

  test("a balance invoice uses only the current link and amount", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const path = `/edit-sessions/${calculatedOrder.id}`;
    await w.ok("POST", path + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    const { orderEdit } = await w.ok("POST", path + "/commit", { collectBalance: "later" }, 201);
    await flush();
    const { paymentUrl } = await w.ok("POST", `/order-edits/${orderEdit.id}/payment-link`, {}, 201);
    await flush();
    const invoices = messages(order.email, /Balance due/);
    assert.equal(invoices.length, 1);
    assert.match(invoices[0].text, /20\.00/);
    assert.match(invoices[0].text, /35\.00/);
    assert.ok(invoices[0].text.includes(paymentUrl));
    const { rows: [notice] } = await w.t.pool.query(`select payload from base.cm__outbox
      where org_id=$1 and topic='orders/edited' and payload->'order_edit'->>'id'=$2
      and payload->'order_edit'->>'payment_link'='true'`, [w.shop.orgId, orderEdit.id]);
    assert.ok(notice.payload.order_edit.expires_at > Date.now() / 1000);
    await w.t.pool.query(`insert into base.cm__outbox (org_id,id,topic,payload)
      values ($1,gen_random_uuid(),'orders/edited',$2)`, [w.shop.orgId, notice.payload]);
    await deliverEmails(w.db, w.email, { now: new Date(notice.payload.order_edit.expires_at * 1000) });
    assert.equal(messages(order.email, /Balance due/).length, 1);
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
