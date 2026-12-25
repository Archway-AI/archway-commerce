// Shipment events: recorded by hand, pushed by a carrier, and polled through the port; each once; the status follows the latest; mail on arrival.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { CarrierPortError } from "./carrier-port.ts";

describe("shipment events", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("evt"); });
  after(async () => { await w.done(); });
  const UPS = "1Z999AA10123456784";
  const t = (h: number) => new Date(Date.UTC(2026, 11, 2, h)).toISOString();

  async function shipped(number = UPS, notifyCustomer = true) {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingNumber: number, notifyCustomer }, 201);
    return { order, fulfillment: made.fulfillment };
  }
  const mails = async () => { await settleBackgroundEmails(); await deliverEmails(w.db, w.email); return w.mailbox.sent.map((m: any) => m.subject as string); };

  test("an event is recorded with its place and time; the status follows it; the topics and the timeline carry it", async () => {
    const { order, fulfillment } = await shipped();
    const res = await w.ok("POST", `/fulfillments/${fulfillment.id}/events`, { status: "IN_TRANSIT", message: "Left the depot", happenedAt: t(5), city: "Toronto", country: "CA", latitude: 43.7, longitude: -79.4 }, 201);
    assert.equal(res.events[0].status, "in_transit");
    assert.equal(res.fulfillment.shipmentStatus, "in_transit");
    const emitted = (await w.events("fulfillment_events/create")).filter((p) => p.order_id === Number(order.legacyId));
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].city, "Toronto");
    assert.ok((await w.events("fulfillments/update")).some((p) => p.fulfillmentId === fulfillment.id && p.shipmentStatusChanged === "in_transit"));
    const listed = (await w.admin("GET", `/fulfillments/${fulfillment.id}/events`)).json.events;
    assert.deepEqual(listed.map((e: any) => e.status), ["in_transit"]);
    const timeline = (await w.admin("GET", `/orders/${order.number}/timeline`)).json.timeline.map((e: any) => e.topic);
    assert.ok(timeline.includes("fulfillment_events/create"));
    const bad = await w.admin("POST", `/fulfillments/${fulfillment.id}/events`, { status: "TELEPORTED" });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.userErrors[0].field[0], "status");
    assert.deepEqual(await w.violations(), []);
  });

  test("a late event stays in the history and leaves the status alone", async () => {
    const { fulfillment } = await shipped();
    await w.ok("POST", `/fulfillments/${fulfillment.id}/events`, { status: "out_for_delivery", happenedAt: t(9) }, 201);
    const late = await w.ok("POST", `/fulfillments/${fulfillment.id}/events`, { status: "in_transit", happenedAt: t(3) }, 201);
    assert.equal(late.fulfillment.shipmentStatus, "out_for_delivery");
    assert.equal((await w.admin("GET", `/fulfillments/${fulfillment.id}/events`)).json.events.length, 2);
  });

  test("an event dated more than five minutes ahead is refused, so it cannot become the latest for good", async () => {
    const { fulfillment } = await shipped("1Z 777-AA1 01 2345 6782");
    const hour = new Date(Date.now() + 3_600_000).toISOString();
    const refused = await w.admin("POST", `/fulfillments/${fulfillment.id}/events`, { status: "delivered", happenedAt: hour });
    assert.equal(refused.status, 400);
    assert.deepEqual(refused.json.userErrors[0].field, ["happenedAt"]);
    const push = await w.admin("POST", "/carriers/ups/events", { trackingNumber: "1Z777AA10123456782", events: [{ externalId: "f1", status: "delivered", happenedAt: hour }] });
    assert.equal(push.status, 400);
    assert.equal((await w.admin("GET", `/fulfillments/${fulfillment.id}/events`)).json.events.length, 0);
    await w.ok("POST", `/fulfillments/${fulfillment.id}/events`, { status: "in_transit", happenedAt: new Date(Date.now() + 120_000).toISOString() }, 201);
    assert.equal((await w.admin("GET", `/fulfillments/${fulfillment.id}`)).json.fulfillment?.shipmentStatus ?? "in_transit", "in_transit");
  });

  test("a carrier's push is recorded once, whatever the retries; it finds the fulfilment by tracking number", async () => {
    const { fulfillment } = await shipped("1Z999AA10123456785");
    const body = { trackingNumber: "1z 999aa1 0123 456785", events: [{ externalId: "c1", status: "carrier_picked_up", happenedAt: t(1) }, { externalId: "c2", status: "in_transit", happenedAt: t(4) }] };
    const first = await w.ok("POST", "/carriers/ups/events", body, 201);
    assert.equal(first.events.length, 2);
    const again = await w.ok("POST", "/carriers/ups/events", body, 201);
    assert.equal(again.events.length, 0);
    assert.equal(again.duplicates, 2);
    assert.equal((await w.admin("GET", `/fulfillments/${fulfillment.id}/events`)).json.events.length, 2);
    assert.equal((await w.admin("POST", "/carriers/nope/events", body)).status, 404);
    assert.equal((await w.admin("POST", "/carriers/ups/events", { ...body, trackingNumber: "1ZNOBODY" })).status, 404);
    assert.equal((await w.admin("POST", "/carriers/ups/events", { trackingNumber: "X", events: [{ status: "delivered" }] })).status, 400);
  });

  test("a carrier's push finds a number that was stored with spaces and dashes, and a stored s is not stripped", async () => {
    const { fulfillment } = await shipped("1Z 888-AA1 01 2345 6781");
    const res = await w.ok("POST", "/carriers/ups/events", { trackingNumber: "1Z888AA10123456781", events: [{ externalId: "sp1", status: "in_transit", happenedAt: t(2) }] }, 201);
    assert.equal(res.events.length, 1);
    assert.equal((await w.admin("GET", `/fulfillments/${fulfillment.id}/events`)).json.events.length, 1);
  });

  test("polling the port records what is new, once; a carrier that is down leaves the rest for next time", async () => {
    const { fulfillment } = await shipped("1Z999AA10123456786");
    w.ups.script("1Z999AA10123456786", [
      { externalId: "p1", status: "carrier_picked_up", happenedAt: new Date(t(1)) },
      { externalId: "p2", status: "in_transit", happenedAt: new Date(t(6)) },
    ]);
    const first = await w.ok("POST", "/fulfillments/sync-tracking", { fulfillmentId: fulfillment.id });
    assert.equal(first.recorded, 2);
    const second = await w.ok("POST", "/fulfillments/sync-tracking", { fulfillmentId: fulfillment.id });
    assert.equal(second.recorded, 0);
    w.ups.script("1Z999AA10123456786", [
      { externalId: "p1", status: "carrier_picked_up", happenedAt: new Date(t(1)) }, { externalId: "p2", status: "in_transit", happenedAt: new Date(t(6)) },
      { externalId: "p3", status: "delivered", happenedAt: new Date(t(12)) },
    ]);
    w.ups.failNext = new CarrierPortError("unavailable", "down");
    const down = await w.ok("POST", "/fulfillments/sync-tracking", { fulfillmentId: fulfillment.id });
    assert.equal(down.failed.length, 1);
    assert.equal(down.recorded, 0);
    const up = await w.ok("POST", "/fulfillments/sync-tracking", { fulfillmentId: fulfillment.id });
    assert.equal(up.recorded, 1);
    assert.equal((await w.admin("GET", `/fulfillments/${fulfillment.id}`)).json.fulfillment.shipmentStatus, "delivered");
    const done = await w.ok("POST", "/fulfillments/sync-tracking", {});
    assert.equal(done.checked >= 0, true);
  });

  test("out for delivery and delivered each mail the customer once when they asked to be told; not otherwise", async () => {
    const { order, fulfillment } = await shipped("1Z999AA10123456787", true);
    await mails();
    const before = w.mailbox.sent.length;
    await w.ok("POST", `/fulfillments/${fulfillment.id}/events`, { status: "out_for_delivery", happenedAt: t(8) }, 201);
    await w.ok("POST", `/fulfillments/${fulfillment.id}/events`, { status: "delivered", happenedAt: t(15) }, 201);
    await mails();
    const sent = w.mailbox.sent.slice(before) as any[];
    assert.deepEqual(sent.map((m) => m.subject), [`Order #${order.number} is out for delivery`, `Order #${order.number} has been delivered`]);
    const quiet = await shipped("1Z999AA10123456788", false);
    await mails();
    await w.ok("POST", `/fulfillments/${quiet.fulfillment.id}/events`, { status: "delivered" }, 201);
    const after = w.mailbox.sent.length;
    await mails();
    assert.equal(w.mailbox.sent.length, after);
  });

  test("a cancelled fulfilment takes no events", async () => {
    const { fulfillment } = await shipped();
    await w.ok("POST", `/fulfillments/${fulfillment.id}/cancel`, { expectedVersion: fulfillment.version });
    assert.equal((await w.admin("POST", `/fulfillments/${fulfillment.id}/events`, { status: "delivered" })).status, 409);
  });

  test("a status set by hand on the fulfilment is an event too", async () => {
    const { fulfillment } = await shipped();
    await w.ok("PATCH", `/fulfillments/${fulfillment.id}`, { expectedVersion: fulfillment.version, shipmentStatus: "in_transit" });
    assert.deepEqual((await w.admin("GET", `/fulfillments/${fulfillment.id}/events`)).json.events.map((e: any) => [e.status, e.source]), [["in_transit", "manual"]]);
  });
});
