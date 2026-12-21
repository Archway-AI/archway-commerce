import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { orders } from "../db/schema.ts";
import { signIn, query, newClient } from "../customer/test-support.ts";
import type { Client } from "../customer/test-support.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("fulfilments", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ful"); });
  after(async () => { await w.done(); });

  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [orderId, variantId])).rows[0].id as string;

  test("shipping everything: the order is fulfilled, stock leaves, events are written, invariants hold", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const before = await w.level(w.shop.B.id);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingCompany: "Canada Post", trackingNumber: "CP1", trackingUrl: "https://track.test/CP1" }, 201);
    assert.equal(made.fulfillment.status, "success");
    assert.equal(made.order.fulfillmentStatus, "fulfilled");
    assert.deepEqual(made.fulfillment.tracking, { company: "Canada Post", number: "CP1", url: "https://track.test/CP1" });
    const after = await w.level(w.shop.B.id);
    assert.deepEqual([after.on_hand, after.committed], [before.on_hand - 2, before.committed - 2]);

    const created = (await w.events("fulfillments/create")).filter((p) => p.order_number === order.number);
    assert.equal(created.length, 1);
    assert.equal(created[0].order_id, Number(order.legacyId));
    assert.equal(created[0].tracking_number, "CP1");
    assert.equal(created[0].line_items[0].quantity, 2);
    assert.equal((await w.events("orders/fulfilled")).filter((p) => p.order_number === order.number).length, 1);

    const detail = (await w.admin("GET", `/orders/${order.number}`)).json;
    assert.equal(detail.fulfillments.length, 1);
    assert.equal(detail.order.fulfillmentStatus, "fulfilled");
    assert.equal(detail.fulfillmentOrders[0].status, "closed");
    assert.equal(detail.lines[0].fulfilledQuantity, 2);
    assert.deepEqual(await w.violations(), []);
  });

  test("a second fulfilment of a shipped order has nothing to ship", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const again = await w.admin("POST", `/orders/${order.number}/fulfillments`, {});
    assert.equal(again.status, 409);
    assert.match(again.json.error, /nothing is left to ship/);
  });

  test("a partial fulfilment, then the rest: partially_fulfilled, then fulfilled; more than is left is refused", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }, { variant: w.shop.A, quantity: 1 }]);
    const lineB = await lineOf(order.id, w.shop.B.id);
    const lineA = await lineOf(order.id, w.shop.A.id);
    const first = await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineB, quantity: 2 }], trackingNumber: "P1" }, 201);
    assert.equal(first.order.fulfillmentStatus, "partial");
    assert.equal((await w.events("orders/partially_fulfilled")).filter((p) => p.order_number === order.number).length, 1);
    assert.equal((await w.events("orders/fulfilled")).filter((p) => p.order_number === order.number).length, 0);

    const tooMany = await w.admin("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineB, quantity: 2 }] });
    assert.equal(tooMany.status, 409);
    assert.match(tooMany.json.error, /only 1 of/);
    const stranger = await w.admin("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: crypto.randomUUID(), quantity: 1 }] });
    assert.equal(stranger.status, 400);

    const fo = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders[0];
    assert.equal(fo.status, "in_progress");
    assert.deepEqual(fo.lineItems.map((l: any) => [l.totalQuantity, l.fulfilledQuantity, l.remainingQuantity]).sort(), [[1, 0, 1], [3, 2, 1]]);

    const rest = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingNumber: "P2" }, 201);
    assert.equal(rest.order.fulfillmentStatus, "fulfilled");
    assert.equal(rest.fulfillment.lines.length, 2);
    assert.equal((await w.events("orders/fulfilled")).filter((p) => p.order_number === order.number).length, 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("tracking can be updated, with the version the caller read; a stale version is a conflict", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { fulfillment } = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingNumber: "OLD" }, 201);
    const updated = await w.ok("PATCH", `/fulfillments/${fulfillment.id}`, { expectedVersion: fulfillment.version, trackingNumber: "NEW", trackingCompany: "UPS", shipmentStatus: "in_transit" });
    assert.equal(updated.fulfillment.tracking.number, "NEW");
    assert.equal(updated.fulfillment.shipmentStatus, "in_transit");
    assert.equal(updated.fulfillment.version, fulfillment.version + 1);
    const stale = await w.admin("PATCH", `/fulfillments/${fulfillment.id}`, { expectedVersion: fulfillment.version, trackingNumber: "X" });
    assert.equal(stale.status, 409);
    assert.equal((await w.admin("PATCH", `/fulfillments/${fulfillment.id}`, { expectedVersion: 2, trackingUrl: "javascript:alert(1)" })).status, 400);
    assert.equal((await w.admin("PATCH", `/fulfillments/${fulfillment.id}`, { expectedVersion: 2, shipmentStatus: "teleported" })).status, 400);
    const events = (await w.events("fulfillments/update")).filter((p) => p.fulfillmentId === fulfillment.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].trackingChanged, true);
    assert.equal(events[0].tracking_number, "NEW");
  });

  test("cancelling a fulfilment puts the stock back and the order back to unfulfilled; it cannot be cancelled or updated twice", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const start = await w.level(w.shop.B.id);
    const { fulfillment } = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const cancelled = await w.ok("POST", `/fulfillments/${fulfillment.id}/cancel`, { expectedVersion: fulfillment.version });
    assert.equal(cancelled.fulfillment.status, "cancelled");
    assert.equal(cancelled.order.fulfillmentStatus, "unfulfilled");
    assert.deepEqual(await w.level(w.shop.B.id), start);
    assert.equal((await w.admin("POST", `/fulfillments/${fulfillment.id}/cancel`, { expectedVersion: cancelled.fulfillment.version })).status, 409);
    assert.equal((await w.admin("PATCH", `/fulfillments/${fulfillment.id}`, { expectedVersion: cancelled.fulfillment.version, trackingNumber: "X" })).status, 409);
    const update = (await w.events("fulfillments/update")).filter((p) => p.fulfillmentId === fulfillment.id).at(-1)!;
    assert.equal(update.status, "cancelled");
    // The order can be shipped again.
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.deepEqual(await w.violations(), []);
  });

  test("an order that is not paid, is on hold or is cancelled cannot be shipped", async () => {
    const unpaid = await w.place([{ variant: w.shop.B, quantity: 1 }], { paid: false });
    assert.match((await w.admin("POST", `/orders/${unpaid.number}/fulfillments`, {})).json.error, /not paid/);
    const held = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.db.update(orders).set({ holdReason: "test hold" }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, held.id)));
    assert.match((await w.admin("POST", `/orders/${held.number}/fulfillments`, {})).json.error, /on hold/);
    assert.equal((await w.admin("POST", `/orders/99999/fulfillments`, {})).status, 404);
  });

  describe("through a provider (the port)", () => {
    test("the provider's tracking lands on the fulfilment; it can be cancelled until the shipment leaves", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { provider: "stub" }, 201);
      assert.equal(made.fulfillment.provider, "stub");
      assert.equal(made.fulfillment.status, "open");
      assert.match(made.fulfillment.tracking.number, /^STUB\d+$/);
      assert.ok(made.fulfillment.providerRef);
      assert.equal(made.order.fulfillmentStatus, "fulfilled");
      const cancelled = await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: (await w.ok("GET", `/fulfillments/${made.fulfillment.id}`, undefined)).fulfillment.version });
      assert.equal(cancelled.fulfillment.status, "cancelled");
      assert.equal((await w.stub.getShipment(made.fulfillment.providerRef))?.status, "cancelled");

      const second = await w.ok("POST", `/orders/${order.number}/fulfillments`, { provider: "stub" }, 201);
      w.stub.advance(second.fulfillment.providerRef);
      const refused = await w.admin("POST", `/fulfillments/${second.fulfillment.id}/cancel`, { expectedVersion: second.fulfillment.version });
      assert.equal(refused.status, 409);
      assert.match(refused.json.error, /already left/);
      assert.deepEqual(await w.violations(), []);
    });

    test("a lost shipment acknowledgment preserves stock ownership and retries the same shipment", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const start = await w.level(w.shop.B.id);
      const original = w.stub.createShipment.bind(w.stub);
      const known = w.stub.shipments.size;
      w.stub.createShipment = async (request) => {
        w.stub.createShipment = original;
        await original(request);
        throw new Error("acknowledgment lost");
      };
      const post = () => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.number}/fulfillments`, {
        method: "POST", body: '{"provider":"stub"}',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": "lost-shipment-ack" },
      });
      const first = await post();
      assert.equal(first.status, 502);
      const { fulfillments } = (await w.admin("GET", `/orders/${order.number}/fulfillments`)).json;
      assert.deepEqual(fulfillments.map((f: { status: string }) => f.status), ["pending"]);
      const current = await w.level(w.shop.B.id);
      assert.equal(current.on_hand, start.on_hand - 2);
      const replay = await post();
      assert.equal(replay.status, 201);
      const done = await replay.json() as { fulfillment: { id: string; status: string } };
      assert.deepEqual([done.fulfillment.id, done.fulfillment.status], [fulfillments[0].id, "open"]);
      assert.equal(w.stub.shipments.size, known + 1);
      assert.deepEqual(await w.level(w.shop.B.id), current);
    });

    test("a provider that refuses leaves a failed fulfilment, the stock where it was, and a 502", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const start = await w.level(w.shop.B.id);
      const { FulfillmentPortError } = await import("../fulfillment/port.ts");
      w.stub.failNext = new FulfillmentPortError("rejected", "the warehouse is closed");
      const res = await w.admin("POST", `/orders/${order.number}/fulfillments`, { provider: "stub" });
      assert.equal(res.status, 502);
      assert.match(res.json.error, /warehouse is closed/);
      assert.deepEqual(await w.level(w.shop.B.id), start);
      const list = (await w.admin("GET", `/orders/${order.number}/fulfillments`)).json.fulfillments;
      assert.deepEqual(list.map((f: any) => f.status), ["failure"]);
      assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.fulfillmentStatus, "unfulfilled");
      // The order ships fine on the next try.
      await w.ok("POST", `/orders/${order.number}/fulfillments`, { provider: "stub" }, 201);
      assert.deepEqual(await w.violations(), []);
    });

    test("an unknown provider is a 400", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const res = await w.admin("POST", `/orders/${order.number}/fulfillments`, { provider: "nope" });
      assert.equal(res.status, 400);
    });
  });

  describe("emails", () => {
    // The webhook sends order confirmations in the background, so the tests look at one recipient's shipping mail, never at a count of everything.
    const shippingMails = (to: string) => w.mailbox.sent.filter((m) => m.to === to && /shipped|Shipping update/.test(m.subject));
    const flush = async () => { await settleBackgroundEmails(); await deliverEmails(w.t.db, w.email); };

    test("notifyCustomer sends the shipping confirmation with tracking; a tracking change with notify sends the update; without notify nothing is sent", async () => {
      const quietOrder = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "quiet@example.com" });
      await w.ok("POST", `/orders/${quietOrder.number}/fulfillments`, { trackingNumber: "Q1" }, 201);
      await flush();
      assert.deepEqual(shippingMails("quiet@example.com"), [], "not asked to notify, so nothing is sent");

      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "mail2@example.com" });
      const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { notifyCustomer: true, trackingCompany: "UPS", trackingNumber: "1Z999", trackingUrl: "https://track.test/1Z999" }, 201);
      await flush();
      assert.equal(shippingMails("mail2@example.com").length, 1);
      const shipped = shippingMails("mail2@example.com")[0];
      assert.match(shipped.subject, new RegExp(`Order #${order.number} has shipped`));
      assert.match(shipped.text, /1Z999/);
      assert.match(shipped.html, /href="https:\/\/track\.test\/1Z999"/);
      assert.match(shipped.text, /orders\/status\//);
      await flush();
      assert.equal(shippingMails("mail2@example.com").length, 1, "sent once");

      // A change of tracking, with notify: the update mail.
      await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: made.fulfillment.version, trackingNumber: "1Z000", notifyCustomer: true });
      await flush();
      assert.equal(shippingMails("mail2@example.com").length, 2);
      assert.match(shippingMails("mail2@example.com")[1].subject, /Shipping update/);
      assert.match(shippingMails("mail2@example.com")[1].text, /1Z000/);
      // A change that is not about tracking sends nothing, even with notify.
      const current = (await w.ok("GET", `/fulfillments/${made.fulfillment.id}`, undefined)).fulfillment;
      await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: current.version, shipmentStatus: "delivered", notifyCustomer: true });
      await flush();
      assert.equal(shippingMails("mail2@example.com").length, 2);
      // Tracking taken off (as a voided label's is: src/fulfillment/labels.ts) is no news to mail, even with notify.
      const later = (await w.ok("GET", `/fulfillments/${made.fulfillment.id}`, undefined)).fulfillment;
      await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: later.version, trackingNumber: null, trackingCompany: null, trackingUrl: null, notifyCustomer: true });
      assert.equal((await w.t.pool.query("select tracking_number from base.cm__fulfillments where id = $1", [made.fulfillment.id])).rows[0].tracking_number, null);
      await flush();
      assert.equal(shippingMails("mail2@example.com").length, 2);
      // A tracking update that gives only a URL is news: it is mailed.
      const bare = (await w.ok("GET", `/fulfillments/${made.fulfillment.id}`, undefined)).fulfillment;
      await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: bare.version, trackingUrl: "https://track.test/url-only", notifyCustomer: true });
      await flush();
      assert.equal(shippingMails("mail2@example.com").length, 3);
      assert.match(shippingMails("mail2@example.com")[2].html, /href="https:\/\/track\.test\/url-only"/);
    });

    test("a mail still queued for a fulfilment that was cancelled is skipped, not sent", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "cancelled@example.com" });
      const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingNumber: "C1" }, 201);
      await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: made.fulfillment.version });
      await w.t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload) values ($1, gen_random_uuid(), 'fulfillments/create', $2)", [w.shop.orgId, JSON.stringify({ fulfillmentId: made.fulfillment.id, notify_customer: true })]);
      await flush();
      assert.deepEqual(shippingMails("cancelled@example.com"), []);
      const row = (await w.t.pool.query("select last_error, delivered_at from base.cm__outbox where payload ->> 'fulfillmentId' = $1 and payload ? 'notify_customer' and topic = 'fulfillments/create' and payload ->> 'id' is null", [made.fulfillment.id])).rows[0];
      assert.match(row.last_error, /skipped: the fulfillment is cancelled/);
      assert.ok(row.delivered_at);
    });
  });

  describe("the Customer Account API shows what was written", () => {
    let client: Client;
    before(async () => { client = await newClient(w.t.db, w.shop.orgId); });
    const ORDER = `query($id: ID!) { order(id: $id) { fulfillmentStatus fulfillments(first: 5) { nodes { status updatedAt latestShipmentStatus trackingInformation { company number url } fulfillmentLineItems(first: 5) { nodes { quantity lineItem { title } } } } } } }`;
    const LIST = `query { customer { orders(first: 5) { nodes { id fulfillmentStatus } } } }`;

    test("a partial fulfilment, then a cancelled one: statuses, tracking and quantities follow", async () => {
      const email = "graphql@example.com";
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { email });
      const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {
        lines: [{ orderLineId: await lineOf(order.id, w.shop.B.id), quantity: 2 }], trackingCompany: "Canada Post", trackingNumber: "CP77", trackingUrl: "https://track.test/CP77", shipmentStatus: "in_transit",
      }, 201);
      const { tokens } = await signIn(w.c, client, email);
      const id = (await query(w.c, tokens.access_token, LIST)).json.data.customer.orders.nodes[0].id;
      const o = (await query(w.c, tokens.access_token, ORDER, { id })).json.data.order;
      assert.equal(o.fulfillmentStatus, "PARTIALLY_FULFILLED");
      assert.equal(o.fulfillments.nodes.length, 1);
      assert.equal(o.fulfillments.nodes[0].status, "SUCCESS");
      assert.equal(o.fulfillments.nodes[0].latestShipmentStatus, "IN_TRANSIT");
      assert.deepEqual(o.fulfillments.nodes[0].trackingInformation, [{ company: "Canada Post", number: "CP77", url: "https://track.test/CP77" }]);
      assert.equal(o.fulfillments.nodes[0].fulfillmentLineItems.nodes[0].quantity, 2);

      await w.ok("PATCH", `/fulfillments/${made.fulfillment.id}`, { expectedVersion: made.fulfillment.version, trackingNumber: "CP78" });
      await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: made.fulfillment.version + 1 });
      const after = (await query(w.c, tokens.access_token, ORDER, { id })).json.data.order;
      assert.equal(after.fulfillmentStatus, "UNFULFILLED");
      assert.equal(after.fulfillments.nodes[0].status, "CANCELLED");
      assert.equal(after.fulfillments.nodes[0].trackingInformation[0].number, "CP78");
    });
  });
});
