import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { settingsFromEnv } from "../../shop/settings.ts";
import { CARRIERS } from "../carriers.ts";
import { carrierPortsFromSettings } from "../shop-ports.ts";
import { EasyPostTracking } from "./easypost-tracking.ts";
import { ShipEngineTracking, parseShipEngineWebhook, verifyShipEngineWebhook } from "./shipengine-tracking.ts";
import { trackingFixture, signatureCases } from "./tracking-fixture.ts";

const track = trackingFixture("ShipEngine", ShipEngineTracking, (req, url) => {
  assert.equal(req.headers["api-key"], "fixture");
  assert.equal(url.pathname, "/v1/tracking");
  assert.equal(url.searchParams.get("carrier_code"), "ups");
  return url.searchParams.get("tracking_number");
}, (tracking_number, events) => ({
  tracking_number, carrier_code: "ups", events: events.map(e => ({
    event_id: e.externalId, occurred_at: e.happenedAt, status_code: "IT",
    description: e.status === "out_for_delivery" ? "Out for delivery" : e.message,
  })),
}));
signatureCases(verifyShipEngineWebhook, "X-Archway-Shipping-Signature", "sha256=");
signatureCases(verifyShipEngineWebhook, "X-Archway-Shipping-Signature", "");

test("ShipEngine rejects HMACs in provider headers", () => {
  const signature = createHmac("sha256", "fixture").update("{}").digest("hex");
  for (const name of ["x-shipengine-signature", "x-shipengine-rsa-sha256-signature"]) {
    assert.equal(verifyShipEngineWebhook("{}", new Headers({ [name]: signature }), "fixture"), false);
  }
});

for (const description of ["Delivered – delayed by weather", "Picked up at Post Office"]) {
  test(`ShipEngine preserves DE for "${description}"`, async () => {
    const events = await track({ events: [{ status_code: "DE", description, occurred_at: "2026-10-20T00:00:00Z" }] });
    assert.deepEqual(events.map(e => e.status), ["delivered"]);
  });
}

for (const [status_code, description, expected] of [
  ["EX", "Severe weather has delayed delivery", "delayed"],
  ["EX", "Delivery attempted - no one available", "attempted_delivery"],
  ["UN", "Delivered, front door", "delivered"],
  ["EX", "", "failure"],
  ["EX", "weather delay", "delayed"],
  ["EX", "Available for pickup at the collection location", "ready_for_pickup"],
  ["EX", "Exception: damaged, arrived at return facility", "failure"],
  ["EX", "Exception: accepted for return to sender", "failure"],
  ["EX", "Exception: picked up by the carrier for return", "failure"],
  ["IT", "Arrived at sort facility", "in_transit"],
  ["UN", "", "confirmed"],
] as const) {
  test(`ShipEngine refines ${status_code} "${description}" to ${expected}`, async () => {
    const events = await track({ events: [{ status_code, description, occurred_at: "2026-10-20T00:00:00Z" }] });
    assert.deepEqual(events.map(e => e.status), [expected]);
  });
}

test("ShipEngine maps scans and shares deterministic IDs across API_TRACK notifications and polls", async () => {
  const occurred_at = "2026-10-20T00:00:00Z";
  const data = { tracking_number: "n 1", events: [
    ...["AC", "NY", "IT", "DE", "EX", "UN", "AT", "SP"].map(status_code => ({ status_code, occurred_at })),
    { status_code: "IT", description: "Out for delivery", occurred_at },
    ...["Picked up", "Delayed", "Label printed"].map(description => ({ description, occurred_at })),
  ] };
  const events = await track(data);
  assert.deepEqual(events.map(e => e.status), ["carrier_picked_up", "label_purchased", "in_transit", "delivered", "failure", "confirmed",
    "attempted_delivery", "ready_for_pickup", "out_for_delivery", "carrier_picked_up", "delayed", "label_printed"]);
  const parsed = parseShipEngineWebhook({ resource_type: "API_TRACK", resource_url: "https://example.invalid/?carrier_code=ups", data });
  assert.equal(parsed?.trackingNumber, "N1");
  assert.deepEqual(parsed?.events.map(e => e.externalId), events.map(e => e.externalId));
  assert.equal(parseShipEngineWebhook({ resource_type: "API_BATCH", data }), null);
  assert.equal(parseShipEngineWebhook({ ...data, carrier_code: "stamps_com" })?.carrierKey, "usps");
});

test("a shop's selected provider covers each registered carrier only with that provider's own key", () => {
  const settings = settingsFromEnv({});
  const keys = { shipengineApiKey: "se", easypostApiKey: "ep" };
  assert.deepEqual(carrierPortsFromSettings(settings), {});
  assert.deepEqual(carrierPortsFromSettings({ ...settings, shipping: { ...keys, trackingProvider: "none" } }), {});
  assert.deepEqual(carrierPortsFromSettings({ ...settings, shipping: { trackingProvider: "easypost", shipengineApiKey: "se" } }), {});
  assert.deepEqual(carrierPortsFromSettings({ ...settings, shipping: { trackingProvider: "shipengine", easypostApiKey: "ep" } }), {});
  for (const trackingProvider of ["shipengine", "easypost"] as const) {
    const ports = carrierPortsFromSettings({ ...settings, shipping: { ...keys, trackingProvider } });
    for (const { key } of CARRIERS) {
      assert.equal(ports[key].carrier, key);
      assert.ok(ports[key] instanceof (trackingProvider === "shipengine" ? ShipEngineTracking : EasyPostTracking));
    }
  }
});
