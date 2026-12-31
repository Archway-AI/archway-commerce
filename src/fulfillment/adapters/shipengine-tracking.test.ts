import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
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

test("ShipEngine native RSA-SHA256 verification checks signature, timestamp replay window, key match, and refuses HMAC confusion", () => {
  const primary = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const other = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const now = Date.UTC(2026, 11, 31, 16, 45, 0);
  const body = '{"resource_type":"API_TRACK","data":{"tracking_number":"1Z999","msg":"café"}}';
  const isoTs = new Date(now - 60_000).toISOString();
  const epochTs = String(Math.floor((now - 60_000) / 1000));
  const rsaSign = (payload: string | Uint8Array, privKey = primary.privateKey) =>
    sign("RSA-SHA256", Buffer.from(payload), privKey).toString("base64");

  // Valid signature with x-shipengine-signature and ISO timestamp.
  const isoSig = rsaSign(`${isoTs}.${body}`);
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": isoSig, "x-shipengine-timestamp": isoTs }), primary.publicKey, now),
    true,
  );
  // Valid signature with x-shipengine-rsa-sha256-signature, Unix epoch timestamp, and Uint8Array body.
  const epochSig = rsaSign(`${epochTs}.${body}`);
  assert.equal(
    verifyShipEngineWebhook(Buffer.from(body, "utf8"), new Headers({ "x-shipengine-rsa-sha256-signature": epochSig, "x-shipengine-timestamp": epochTs }), primary.publicKey, now),
    true,
  );
  // Valid signature without timestamp header (signed over raw body).
  const rawSig = rsaSign(body);
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": rawSig }), primary.publicKey, now),
    true,
  );
  // Stripping timestamp from a timestamped signature must fail.
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": isoSig }), primary.publicKey, now),
    false,
  );
  // Tampered payload fails.
  assert.equal(
    verifyShipEngineWebhook(body + " ", new Headers({ "x-shipengine-signature": isoSig, "x-shipengine-timestamp": isoTs }), primary.publicKey, now),
    false,
  );
  // Expired timestamp (> 5 minutes old) fails even with a valid RSA signature.
  const expiredTs = new Date(now - 5 * 60_000 - 1_000).toISOString();
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": rsaSign(`${expiredTs}.${body}`), "x-shipengine-timestamp": expiredTs }), primary.publicKey, now),
    false,
  );
  // Far-future timestamp (> 5 minutes ahead) fails.
  const futureTs = new Date(now + 5 * 60_000 + 1_000).toISOString();
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": rsaSign(`${futureTs}.${body}`), "x-shipengine-timestamp": futureTs }), primary.publicKey, now),
    false,
  );
  // Malformed or empty timestamp fails.
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": isoSig, "x-shipengine-timestamp": "not-a-date" }), primary.publicKey, now),
    false,
  );
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": rawSig, "x-shipengine-timestamp": "" }), primary.publicKey, now),
    false,
  );
  // Wrong RSA key fails.
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": isoSig, "x-shipengine-timestamp": isoTs }), other.publicKey, now),
    false,
  );
  // Malformed PEM fails cleanly without throwing.
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-shipengine-signature": isoSig, "x-shipengine-timestamp": isoTs }), "-----BEGIN PUBLIC KEY-----\nnot-valid\n-----END PUBLIC KEY-----", now),
    false,
  );
  // Algorithm-confusion guard: HMAC signed with the public PEM in x-archway-shipping-signature must be rejected.
  const confusedHmac = "sha256=" + createHmac("sha256", primary.publicKey).update(body).digest("hex");
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-archway-shipping-signature": confusedHmac }), primary.publicKey, now),
    false,
  );
  // Legacy HMAC relay still succeeds with a shared secret.
  const relaySig = "sha256=" + createHmac("sha256", "relay-secret").update(body).digest("hex");
  assert.equal(
    verifyShipEngineWebhook(body, new Headers({ "x-archway-shipping-signature": relaySig }), "relay-secret", now),
    true,
  );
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
