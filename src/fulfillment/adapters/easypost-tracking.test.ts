import assert from "node:assert/strict";
import { test } from "node:test";
import { EasyPostTracking, parseEasyPostWebhook, verifyEasyPostWebhook } from "./easypost-tracking.ts";
import { trackingFixture, signatureCases } from "./tracking-fixture.ts";

const track = trackingFixture("EasyPost", EasyPostTracking, (req, url) => {
  assert.equal(req.headers.authorization, "Basic " + Buffer.from("fixture:").toString("base64"));
  assert.equal(url.pathname, "/v2/trackers");
  return url.searchParams.get("tracking_code");
}, (tracking_code, events) => ({
  trackers: [{ carrier: "UPS", tracking_code, tracking_details: events.map(e => ({
    id: e.externalId, datetime: e.happenedAt, status: e.status, message: e.message,
    status_detail: e.status === "carrier_picked_up" ? "picked_up" : null,
  })) }],
}));
signatureCases(verifyEasyPostWebhook, "X-Hmac-Signature", "hmac-sha256-hex=");

test("EasyPost maps each scan and shares deterministic IDs across tracker notifications and polls", async () => {
  const statuses = ["pre_transit", "in_transit", "out_for_delivery", "delivered", "available_for_pickup", "return_to_sender", "failure", "cancelled", "error"];
  const details = ["arrived_at_pickup_location", "delivery_attempted", "delayed"];
  const result = { tracking_code: "n 1", carrier: "UPS", tracking_details: [
    ...statuses.map(status => ({ status, datetime: "2026-10-20T00:00:00Z" })),
    ...details.map(status_detail => ({ status_detail, status: "in_transit", datetime: "2026-10-21T00:00:00Z" })),
  ] };
  const events = await track({ trackers: [{ ...result, carrier: "USPS" }, result] });
  assert.deepEqual(events.map(e => e.status), ["label_purchased", "in_transit", "out_for_delivery", "delivered", "ready_for_pickup",
    "failure", "failure", "failure", "failure", "ready_for_pickup", "attempted_delivery", "delayed"]);
  for (const description of ["tracker.updated", "tracker.created"]) {
    const parsed = parseEasyPostWebhook({ description, result });
    assert.equal(parsed?.trackingNumber, "N1");
    assert.deepEqual(parsed?.events.map(e => e.externalId), events.map(e => e.externalId));
  }
  assert.equal(parseEasyPostWebhook({ description: "shipment.created", result }), null);
  assert.deepEqual(await track({ trackers: [] }), []);
  assert.deepEqual(await track({ trackers: [{ ...result, tracking_code: "N2" }] }), []);
});

test("EasyPost summary IDs survive tracker timestamp changes and distinguish status changes", async () => {
  const tracker = { id: "trk_1", tracking_code: "N1", carrier: "UPS", tracking_details: [] };
  const poll = async (updated_at: string, status: string) => {
    const [event] = await track({ trackers: [{ ...tracker, updated_at, status }] });
    return event.externalId;
  };
  const first = await poll("2026-10-20T00:00:00Z", "in_transit");
  assert.equal(await poll("2026-10-21T00:00:00Z", "in_transit"), first);
  assert.notEqual(await poll("2026-10-22T00:00:00Z", "delivered"), first);
});
