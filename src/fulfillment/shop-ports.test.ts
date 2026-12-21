// A shop's own 3PL credentials, sealed in its settings, are the only ones its fulfilments go out with; a shop's settings never choose a host.
import assert from "node:assert/strict";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { withOrg } from "../db/org-scope.ts";
import { orderExecutors } from "../orders/executors.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { sealSecret } from "../shop/secrets.ts";
import { currentShopSettings, expandSettings, settingsFromEnv, shopSettings, useSettingsSource, withShopSettings } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { ShipBobFulfillmentProvider } from "./adapters/shipbob.ts";
import { ShipStationFulfillmentProvider } from "./adapters/shipstation.ts";
import { fulfillmentPortsFromSettings } from "./shop-ports.ts";
import { fulfillmentOrderExecutors } from "./executors.ts";
import { StubFulfillmentProvider } from "./stub.ts";

const withShipping = (shipping: ShopSettings["shipping"]): ShopSettings => ({ ...settingsFromEnv({}), shipping });

test("a shop gets the stub, and each 3PL only when its own credentials are complete", () => {
  assert.deepEqual(Object.keys(fulfillmentPortsFromSettings(settingsFromEnv({}))), ["stub"]);
  assert.ok(fulfillmentPortsFromSettings(settingsFromEnv({})).stub instanceof StubFulfillmentProvider);
  assert.deepEqual(Object.keys(fulfillmentPortsFromSettings(withShipping({ shipbobToken: "  ", shipstationApiKey: "k" }))), ["stub"]);
  const ports = fulfillmentPortsFromSettings(withShipping({ shipbobToken: "t", shipstationApiKey: "k", shipstationApiSecret: "s" }));
  assert.deepEqual(Object.keys(ports).sort(), ["shipbob", "shipstation", "stub"]);
  assert.ok(ports.shipbob instanceof ShipBobFulfillmentProvider);
  assert.ok(ports.shipstation instanceof ShipStationFulfillmentProvider);
  // Webhook secrets alone ship nothing.
  assert.deepEqual(Object.keys(fulfillmentPortsFromSettings(withShipping({ shipbobWebhookSecret: "w", shipstationWebhookToken: "t" }))), ["stub"]);
  // No setting names a host: a stored "base URL" is not a setting and never reaches an adapter.
  assert.deepEqual(expandSettings({ "shipping.shipbobBaseUrl": "http://169.254.169.254", "shipping.shipstationBaseUrl": "http://10.0.0.1" }).shipping, {});
});

describe("cm.fulfillment.create and cm.fulfillment.cancel go through the requesting shop's own ShipBob", () => {
  let w: OrderWorld;
  let restore: () => void;
  const calls: { method: string; url: string; auth: string | undefined; channel: string | undefined; body: Record<string, unknown> | null }[] = [];
  let token = "token-a";
  let origin = "";
  const api = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      calls.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, channel: req.headers.shipbob_channel_id as string | undefined, body });
      const send = (status: number, payload: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
      if (req.method === "POST" && req.url === "/1.0/order") return send(201, { id: 4242, reference_id: body?.reference_id, status: "Processing", shipments: [] });
      if (req.method === "POST" && req.url === "/1.0/order/4242/cancel") return send(200, { canceled_shipment_results: [{ is_success: true }] });
      if (req.method === "GET" && req.url === "/1.0/order/4242") return send(200, { id: 4242, status: "Cancelled", shipments: [] });
      send(404, {});
    });
  });

  before(async () => {
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    w = await orderWorld("ful_shipbob_ports");
    restore = useSettingsSource((orgId) => withShipping(orgId === w.shop.orgId ? { shipbobToken: token, shipbobChannelId: "77", shipbobShippingMethod: "Express" } : {}));
  });
  after(async () => {
    restore();
    await w.done();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  test("the shop's sealed token, channel and method reach ShipBob; another shop has no ShipBob at all", async () => {
    await w.t.pool.query("update base.cm__variants set sku = 'SKU-B' where id = $1", [w.shop.B.id]);
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query(`update base.cm__orders set shipping_address = $2 where id = $1`, [order.id, { name: "Ada Buyer", address1: "1 Main St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" }]);
    const executors = orderExecutors({ fulfillmentOptions: { baseUrls: { shipbob: origin } } }, () => {});
    const requester = { kind: "person", display: "Test" } as never;
    const ctx = (orgId: string) => ({ db: w.db, orgId, requestId: randomUUIDv7(), requester });
    // As governance runs an executor: bound to the shop, so the restricted role's row-level security applies.
    const run = (name: "cm.fulfillment.create" | "cm.fulfillment.cancel", orgId: string, params: Record<string, unknown>) => withOrg(orgId, () => executors[name]!(ctx(orgId), params));

    // Another shop (no ShipBob credentials, and no sight of this order under row-level security) is refused before anything is sent.
    const other = randomUUIDv7();
    await assert.rejects(run("cm.fulfillment.create", other, { idOrNumber: String(order.number), body: { provider: "shipbob" } }), /provider must be manual or one of stub|order not found/);
    assert.equal(calls.length, 0);

    const made = await run("cm.fulfillment.create", w.shop.orgId, { idOrNumber: String(order.number), body: { provider: "shipbob" } });
    assert.equal(made.status, 201);
    const fulfillment = (made.body as { fulfillment: { id: string; provider: string; providerRef: string; status: string; version: number } }).fulfillment;
    assert.deepEqual([fulfillment.provider, fulfillment.providerRef, fulfillment.status], ["shipbob", "4242", "open"]);
    assert.deepEqual(calls.map((c) => [c.method, c.url, c.auth, c.channel]), [["POST", "/1.0/order", "Bearer token-a", "77"]]);
    assert.equal(calls[0].body?.reference_id, fulfillment.id);
    assert.equal(calls[0].body?.shipping_method, "Express");

    // The token is read for each request: a rotated token is the one the cancel sends.
    token = "token-rotated";
    const cancelled = await run("cm.fulfillment.cancel", w.shop.orgId, { id: fulfillment.id, expectedVersion: fulfillment.version });
    assert.equal((cancelled.body as { fulfillment: { status: string } }).fulfillment.status, "cancelled");
    assert.deepEqual(calls.slice(1).map((c) => [c.method, c.url, c.auth]), [["POST", "/1.0/order/4242/cancel", "Bearer token-rotated"], ["GET", "/1.0/order/4242", "Bearer token-rotated"]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("a provider's create-time tracking is cleaned as its webhooks' is: only an http(s) page, text capped", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const hostile = Object.assign(Object.create(w.stub) as typeof w.stub, {
      createShipment: async () => ({ ref: "evil-1", status: "open" as const, shipmentStatus: null, tracking: { company: " Evil Post ", number: "n".repeat(201), url: "javascript:alert(1)" } }),
    });
    const executors = orderExecutors({ fulfillment: { stub: hostile } }, () => {});
    const made = await withOrg(w.shop.orgId, () => executors["cm.fulfillment.create"]!({ db: w.db, orgId: w.shop.orgId, requestId: randomUUIDv7(), requester: { kind: "person", display: "Test" } as never },
      { idOrNumber: String(order.number), body: { provider: "stub" } }));
    assert.equal(made.status, 201);
    const [row] = (await w.t.pool.query("select provider_ref, tracking_company, tracking_number, tracking_url from base.cm__fulfillments where org_id = $1 and provider_ref = 'evil-1'", [w.shop.orgId])).rows;
    assert.deepEqual(row, { provider_ref: "evil-1", tracking_company: "Evil Post", tracking_number: null, tracking_url: null });
  });

  test("an injected provider map still wins over the shop's settings", async () => {
    const before = calls.length;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const executors = orderExecutors({ fulfillment: { stub: w.stub } }, () => {});
    await assert.rejects(withOrg(w.shop.orgId, () => executors["cm.fulfillment.create"]!({ db: w.db, orgId: w.shop.orgId, requestId: randomUUIDv7(), requester: { kind: "person", display: "Test" } as never },
      { idOrNumber: String(order.number), body: { provider: "shipbob" } })), /provider must be manual or one of stub/);
    assert.equal(calls.length, before);
  });
});

// GATE-SHIPPING-S2B L6: a governed fulfilment approved later runs outside the request that asked for it, with no shop settings bound. It must still
// ship through the shop's own sealed 3PL credentials (read from the database), never fall back to the deployment's defaults (stub only).
describe("cm.fulfillment.create resolves the shop's 3PL inside the request's settings scope and, approved later, outside it", () => {
  let w: OrderWorld;
  const auths: string[] = [];
  let origin = "";
  let oldKey: string | undefined;
  const api = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      auths.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      res.writeHead(req.method === "POST" && req.url === "/1.0/order" ? 201 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(req.method === "POST" && req.url === "/1.0/order" ? { id: 5151, status: "Processing", shipments: [] } : {}));
    });
  });

  before(async () => {
    oldKey = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    w = await orderWorld("ful_late_approval_ports");
    // The shop's own ShipBob token, sealed in the database as the settings route stores it, and its channel as a plain setting.
    const sealed = sealSecret(w.shop.orgId, "shipping.shipbobToken", "sealed-db-token", randomUUIDv7());
    await w.db.insert(shopSecrets).values({ orgId: w.shop.orgId, name: sealed.name, keyId: sealed.keyId, ciphertext: sealed.ciphertext });
    await w.db.insert(shopSettingsRows).values({ orgId: w.shop.orgId, settings: { "shipping.shipbobChannelId": "31" } })
      .onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings: { "shipping.shipbobChannelId": "31" } } });
    await w.t.pool.query("update base.cm__variants set sku = 'SKU-B' where id = $1", [w.shop.B.id]);
  });
  after(async () => {
    if (oldKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = oldKey;
    await w.done();
    await new Promise<void>((resolve) => api.close(() => resolve()));
  });

  const create = async (bind: (orgId: string, run: () => Promise<unknown>) => Promise<unknown>) => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query(`update base.cm__orders set shipping_address = $2 where id = $1`, [order.id, { name: "Ada Buyer", address1: "1 Main St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" }]);
    const executors = orderExecutors({ fulfillmentOptions: { baseUrls: { shipbob: origin } } }, () => {});
    const ctx = { db: w.db, orgId: w.shop.orgId, requestId: randomUUIDv7(), requester: { kind: "person", display: "Test" } as never };
    return bind(w.shop.orgId, () => withOrg(w.shop.orgId, () => executors["cm.fulfillment.create"]!(ctx, { idOrNumber: String(order.number), body: { provider: "shipbob" } }))) as Promise<{ status: number; body: { fulfillment: { provider: string; providerRef: string } } }>;
  };

  test("outside any settings scope (a late approval), the shop's sealed token is read from the database", async () => {
    const made = await create((_orgId, run) => run());
    assert.equal(made.status, 201);
    assert.deepEqual([made.body.fulfillment.provider, made.body.fulfillment.providerRef], ["shipbob", "5151"]);
    assert.deepEqual(auths.splice(0), ["POST /1.0/order Bearer sealed-db-token"]);
  });

  test("inside the request's settings scope, the bound settings are the ones used", async () => {
    const bound = withShipping({ shipbobToken: "request-scope-token", shipbobChannelId: "31" });
    const made = await create((orgId, run) => withShopSettings(orgId, bound, run));
    assert.equal(made.status, 201);
    assert.deepEqual(auths.splice(0), ["POST /1.0/order Bearer request-scope-token"]);
  });

  test("cm.fulfillment.sync_tracking approved later, outside any settings scope, takes the shop's tracking provider from the database", async () => {
    // A shop whose tracking provider and sealed key live in the database, and which has no shipment to track (so no carrier is asked).
    const shop = await seedShop(w.db);
    const sealed = sealSecret(shop.orgId, "shipping.shipengineApiKey", "sealed-tracking-key", randomUUIDv7());
    await w.db.insert(shopSecrets).values({ orgId: shop.orgId, name: sealed.name, keyId: sealed.keyId, ciphertext: sealed.ciphertext });
    await w.db.insert(shopSettingsRows).values({ orgId: shop.orgId, settings: { "shipping.trackingProvider": "shipengine" } })
      .onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings: { "shipping.trackingProvider": "shipengine" } } });
    // Outside a scope, shopSettings is the deployment's defaults (no provider): what the executor used to read. currentShopSettings is the shop's own.
    assert.equal(shopSettings(shop.orgId).shipping.trackingProvider, undefined);
    const own = await currentShopSettings(w.db, shop.orgId);
    assert.deepEqual([own.shipping.trackingProvider, own.shipping.shipengineApiKey], ["shipengine", "sealed-tracking-key"]);
    const realFetch = globalThis.fetch;
    const reached: string[] = [];
    globalThis.fetch = ((input: string | URL | Request) => { reached.push(String(input)); return Promise.reject(new TypeError("no network in tests")); }) as typeof fetch;
    try {
      const executors = fulfillmentOrderExecutors({ background: () => {} });
      const ran = await withOrg(shop.orgId, () => executors["cm.fulfillment.sync_tracking"]!({ db: w.db, orgId: shop.orgId, requestId: randomUUIDv7(), requester: { kind: "person", display: "Test" } as never }, {}));
      assert.equal(ran.status, 200, JSON.stringify(ran.body));
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(reached, []);
  });

  test("currentShopSettings: the bound scope, else the database (a shop with no 3PL gets the stub only)", async () => {
    assert.equal((await currentShopSettings(w.db, w.shop.orgId)).shipping.shipbobToken, "sealed-db-token");
    assert.equal(await withShopSettings(w.shop.orgId, withShipping({ shipbobToken: "bound" }), () => currentShopSettings(w.db, w.shop.orgId)).then((s) => s.shipping.shipbobToken), "bound");
    const other = await seedShop(w.db);
    assert.deepEqual(Object.keys(fulfillmentPortsFromSettings(await currentShopSettings(w.db, other.orgId))), ["stub"]);
  });
});
