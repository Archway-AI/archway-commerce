// Notifications parity: the outbox topics that used to send fixed wording (order edits, account invites, disputes) now render the shop's own
// notification template, and fulfilment status changes of pickup and local delivery orders send their own notices. Each is checked against the
// shop's template edits (a custom subject, the on/off switch) and the documented aliases (shop_name, order_name, has_high_risks?).
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orders, outbox } from "../db/schema.ts";
import { deliverEmails, DISPATCHED_TOPICS, settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { NOTIFICATION_LIST } from "./catalogue.ts";

describe("notifications parity delivery", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ntfparity", { stockA: 50 }); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const flush = async () => { await settleBackgroundEmails(); await deliverEmails(w.db, w.email); };
  const mailTo = (address: string | null) => w.mailbox.sent.filter((m) => m.to === address);

  test("every topic the catalogue promises is one the deliverer claims", () => {
    const topics: readonly string[] = DISPATCHED_TOPICS;
    for (const spec of NOTIFICATION_LIST) if (spec.topic !== null) assert.ok(topics.includes(spec.topic), `${spec.handle}: ${spec.topic}`);
  });

  test("an order edit renders the shop's order_edited template with the edit's additions, price change and new total", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email: "edit-template@example.com" });
    await flush();
    await w.ok("PATCH", "/notifications/order_edited", { subject: "{{ shop_name }}: {{ order_name }} changed" });
    try {
      const before = mailTo("edit-template@example.com").length;
      const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as { id: string };
      await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
      await w.ok("POST", `/edit-sessions/${s.id}/commit`, { notifyCustomer: true, staffNote: "internal only" }, 201);
      await flush();
      const [mail] = mailTo("edit-template@example.com").slice(before);
      assert.ok(mail, "the edit was mailed");
      assert.equal(mail.subject, `Test shop: #${order.number} changed`);
      assert.match(mail.html, /<h2 style="font-size:18px;margin:16px 0 8px;">Added<\/h2>/);
      assert.match(mail.text, /Change in price: \+\$/);
      assert.match(mail.text, /Updated total: \$/);
      assert.doesNotMatch(mail.html + mail.text, /internal only/);
    } finally {
      await w.ok("POST", "/notifications/order_edited/revert", {});
    }
  });

  test("an account invitation renders customer_account_invite; the subject typed for the invitation wins over the template's", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "invitee@example.com" });
    await flush();
    w.email.storefrontUrl = "https://store.example.test";
    try {
      await w.ok("PATCH", "/notifications/customer_account_invite", { subject: "Join {{ shop_name }}" });
      await w.ok("POST", `/customers/${order.customerId}/send-invite`, { email: { customMessage: "We kept your order history for you." } });
      await flush();
      const [plain] = mailTo("invitee@example.com").filter((m) => m.subject === "Join Test shop");
      assert.ok(plain, "the shop's template subject is used");
      assert.match(plain.text, /We kept your order history for you\./);
      assert.match(plain.text, /Activate your account: https:\/\/store\.example\.test\/account/);
      assert.match(plain.html, /<h1 style="font-size:24px;margin:0 0 8px;">Activate your account<\/h1>/);

      await w.ok("POST", `/customers/${order.customerId}/send-invite`, { email: { subject: "A personal invitation" } });
      await flush();
      assert.equal(mailTo("invitee@example.com").filter((m) => m.subject === "A personal invitation").length, 1);
    } finally {
      delete w.email.storefrontUrl;
      await w.ok("POST", "/notifications/customer_account_invite/revert", {});
    }
  });

  test("a dispute renders staff_order_dispute_update to the shop's address, and turning it off sends nothing", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await flush();
    const dispute = (id: string) => w.db.insert(outbox).values({
      orgId: w.shop.orgId, id: randomUUIDv7(), topic: "disputes/create",
      payload: { id, order_id: Number(order.legacyId), type: "chargeback", currency: "CAD", amount: "15.00", reason: "fraudulent", evidence_due_by: "2027-01-15T00:00:00.000Z" },
    });
    await dispute("dp_parity_1");
    await flush();
    const [mail] = mailTo("shop@archway.test").filter((m) => m.text.includes("dp_parity_1"));
    assert.ok(mail, "the shop was told");
    assert.equal(mail.subject, `Payment dispute on order #${order.number} (15.00 CAD)`);
    assert.match(mail.text, /A chargeback was opened on order #\d+\./);
    assert.match(mail.text, /Amount: 15\.00 CAD/);
    assert.match(mail.text, /Reason: fraudulent/);
    assert.match(mail.text, /Respond by: 2027-01-15/);

    await w.ok("PATCH", "/notifications/staff_order_dispute_update", { enabled: false });
    try {
      await dispute("dp_parity_2");
      await flush();
      assert.equal(mailTo("shop@archway.test").filter((m) => m.text.includes("dp_parity_2")).length, 0);
      const rows = await w.db.select({ payload: outbox.payload, lastError: outbox.lastError, deliveredAt: outbox.deliveredAt }).from(outbox)
        .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "disputes/create")));
      const off = rows.find((r) => (r.payload as { id?: string }).id === "dp_parity_2");
      assert.equal(off?.lastError, "skipped: notification disabled");
      assert.ok(off?.deliveredAt, "a turned-off notice is marked done, not retried");
    } finally {
      await w.ok("PATCH", "/notifications/staff_order_dispute_update", { enabled: true });
    }
  });

  test("a local delivery sends its own out-for-delivery, missed and delivered notices; a shipped order keeps the shipping ones", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "local@example.com" });
    await w.db.update(orders).set({ shippingMethod: { kind: "local_delivery", title: "Local delivery" } }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    await flush();
    const f = (await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: true }, 201)).fulfillment as { id: string; version: number };
    let version = f.version;
    const status = async (shipmentStatus: string) => {
      const res = await w.ok("PATCH", `/fulfillments/${f.id}`, { expectedVersion: version, shipmentStatus, notifyCustomer: true });
      version = (res.fulfillment as { version: number }).version;
      await flush();
    };
    const subjects = () => mailTo("local@example.com").map((m) => m.subject);
    await status("OUT_FOR_DELIVERY");
    assert.ok(subjects().includes(`Order #${order.number} is on its way to you`), subjects().join(" | "));
    await status("ATTEMPTED_DELIVERY");
    assert.ok(subjects().includes(`We missed you with order #${order.number}`), subjects().join(" | "));
    await status("DELIVERED");
    assert.ok(subjects().includes(`Order #${order.number} was delivered`), subjects().join(" | "));
    assert.ok(!subjects().some((s) => /is out for delivery|has been delivered/.test(s)), "no carrier-shipping wording for a local delivery");

    const shipped = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "shipped@example.com" });
    await flush();
    const g = (await w.ok("POST", `/orders/${shipped.number}/fulfillments`, { notifyCustomer: true }, 201)).fulfillment as { id: string; version: number };
    await w.ok("PATCH", `/fulfillments/${g.id}`, { expectedVersion: g.version, shipmentStatus: "ATTEMPTED_DELIVERY", notifyCustomer: true });
    await flush();
    assert.ok(!mailTo("shipped@example.com").some((m) => /missed you/.test(m.subject)), "an attempted delivery of a shipped order sends no missed notice");
  });

  test("a pickup order that is collected sends local_pickup_picked_up, and turning it off sends nothing", async () => {
    const pickup = async (email: string) => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
      await w.db.update(orders).set({ shippingMethod: { kind: "pickup", title: "Pickup" } }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
      await flush();
      const f = (await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: true }, 201)).fulfillment as { id: string; version: number };
      const ready = await w.ok("PATCH", `/fulfillments/${f.id}`, { expectedVersion: f.version, shipmentStatus: "READY_FOR_PICKUP", notifyCustomer: true });
      await flush();
      await w.ok("PATCH", `/fulfillments/${f.id}`, { expectedVersion: (ready.fulfillment as { version: number }).version, shipmentStatus: "DELIVERED", notifyCustomer: true });
      await flush();
      return order;
    };
    const order = await pickup("pickup@example.com");
    const subjects = mailTo("pickup@example.com").map((m) => m.subject);
    assert.ok(subjects.includes(`Order #${order.number} is ready for pickup`), subjects.join(" | "));
    assert.ok(subjects.includes(`Order #${order.number} was picked up`), subjects.join(" | "));

    await w.ok("PATCH", "/notifications/local_pickup_picked_up", { enabled: false });
    try {
      await pickup("pickup-off@example.com");
      assert.ok(!mailTo("pickup-off@example.com").some((m) => /picked up/.test(m.subject)));
    } finally {
      await w.ok("PATCH", "/notifications/local_pickup_picked_up", { enabled: true });
    }
  });

  test("a staff new-order alert gets has_high_risks? from the order's risk level", async () => {
    await w.t.pool.query("update base.cm__shops set staff_notification_addresses=$2, hold_high_risk_orders=false where org_id=$1", [w.shop.orgId, ["risk-staff@shop.test"]]);
    await w.ok("PATCH", "/notifications/staff_new_order", { subject: "{% if has_high_risks? %}[High risk] {% endif %}New order {{ order_name }} at {{ shop_name }}" });
    try {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      await flush();
      const [low] = mailTo("risk-staff@shop.test");
      assert.equal(low?.subject, `New order #${order.number} at Test shop`);

      const risky = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      await settleBackgroundEmails();
      await w.db.update(orders).set({ riskLevel: "HIGH" }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, risky.id)));
      await w.db.update(outbox)
        .set({ deliveredAt: null, attempts: 0, nextAttemptAt: new Date(0), emailRecipient: "risk-staff@shop.test", lastError: null })
        .where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "staff_notifications/new_order")));
      w.mailbox.sent.length = 0;
      await flush();
      const subjects = mailTo("risk-staff@shop.test").map((m) => m.subject);
      assert.ok(subjects.includes(`[High risk] New order #${risky.number} at Test shop`), subjects.join(" | "));
    } finally {
      await w.ok("POST", "/notifications/staff_new_order/revert", {});
      await w.t.pool.query("update base.cm__shops set staff_notification_addresses='{}' where org_id=$1", [w.shop.orgId]);
    }
  });
});
