// Live checkout rates: packing a cart into a parcel and a customs declaration, the 1.5 s fallback to the shop's own rates, the shop's settings
// choosing a provider (never a host), and a checkout start that offers live rates or falls back. Every provider is a local node:http mock on the
// loopback interface: no request leaves the machine.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { withOrg } from "../db/org-scope.ts";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import { completeDirectSession } from "../checkout/core.ts";
import type { CheckoutDeps } from "../checkout/config.ts";
import { CheckoutRefused, IN_FLIGHT_SECONDS, prepareCheckout } from "../checkout/start.ts";
import type { Created } from "../checkout/start.ts";
import { setLogSink } from "../ops/log.ts";
import { expandSettings, useSettingsSource } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { EasyPostRatesLabels } from "./adapters/easypost-rates-labels.ts";
import { ShipEngineRatesLabels } from "./adapters/shipengine-rates-labels.ts";
import { buildCheckoutParcels, liveZone, quoteLiveCheckoutRates } from "./live-rates.ts";
import type { PackLine } from "./live-rates.ts";
import { RATE_DESTINATION, RATE_ORIGIN, rateRequest } from "./rate-contract.ts";
import { validateCustoms, validateParcel } from "./rate-port.ts";
import { labelPortFromSettings, ratePortFromSettings } from "./shop-ports.ts";

type Json = Record<string, any>;
type Mode = "ok" | "stall" | "500" | "429" | "400" | "empty";
/** `during`: run inside the provider's handler, while checkout waits on it (before it answers). */
const state = { mode: "ok" as Mode, calls: 0, bodies: [] as Json[], keys: [] as string[], during: null as (() => Promise<void>) | null };
const hanging: ServerResponse[] = [];
const reply = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const read = async (req: IncomingMessage): Promise<Json> => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
};
const RATES = [
  { carrier: "UPS", code: "ups", service: "ups_ground", amount: "12.50", days: 5 },
  { carrier: "USPS", code: "usps", service: "usps_priority_mail", amount: "7.58", days: 2 },
];

// One loopback server stands in for both providers: ShipEngine's POST /v1/rates and EasyPost's POST /v2/shipments.
const server = createServer(async (req, res) => {
  const body = await read(req);
  state.calls++;
  state.bodies.push(body);
  state.keys.push(String(req.headers["api-key"] ?? req.headers.authorization ?? ""));
  if (state.during) await state.during();
  if (state.mode === "stall") return void hanging.push(res);
  if (state.mode === "500") return reply(res, 500, { errors: [{ message: "down" }] });
  if (state.mode === "429") return reply(res, 429, { errors: [{ message: "slow down" }] });
  if (state.mode === "400") return reply(res, 400, { errors: [{ message: "carrier account deactivated" }] });
  const currency = (body.shipment?.packages ? "cad" : "CAD");
  const rates = state.mode === "empty" ? [] : RATES;
  if (req.url === "/v1/rates") {
    return reply(res, 200, { rate_response: { shipment_id: "se-shp-1", status: "completed", errors: [], invalid_rates: [], rates: rates.map((r, i) => ({
      rate_id: `se-rate-${i}`, carrier_code: r.code, carrier_friendly_name: r.carrier, service_code: r.service, service_type: r.service.replace(/_/g, " "),
      shipping_amount: { currency, amount: Number(r.amount) }, delivery_days: r.days, validation_status: "valid", error_messages: [],
    })) } });
  }
  if (req.url === "/v2/shipments") {
    return reply(res, 201, { id: "shp_1", rates: rates.map((r, i) => ({ id: `rate_${i}`, shipment_id: "shp_1", carrier: r.carrier, service: r.service, rate: r.amount, currency, delivery_days: r.days })) });
  }
  return reply(res, 404, {});
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const baseUrls = { shipengine: baseUrl, easypost: baseUrl };
// Any fetch to somewhere other than the mock fails the test: nothing leaves the machine.
const realFetch = globalThis.fetch;
const refused: string[] = [];
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!target.startsWith(`${baseUrl}/`)) {
    refused.push(target);
    return Promise.reject(new TypeError(`a test tried to reach ${target}`));
  }
  return realFetch(input, init);
}) as typeof fetch;
after(async () => {
  for (const res of hanging.splice(0)) res.destroy();
  globalThis.fetch = realFetch;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
const reset = (mode: Mode = "ok") => { state.mode = mode; state.calls = 0; state.bodies = []; state.keys = []; state.during = null; for (const res of hanging.splice(0)) res.destroy(); };

const settings = (shipping: Record<string, string>): ShopSettings => expandSettings(Object.fromEntries(Object.entries(shipping).map(([k, v]) => [`shipping.${k}`, v])));

const line = (extra: Partial<PackLine> = {}): PackLine => ({ title: "Cotton tee", quantity: 1, unitMinor: 2500n, requiresShipping: true, weightGrams: 200, ...extra });

describe("buildCheckoutParcels", () => {
  const box = { lengthMm: 300, widthMm: 200, heightMm: 100, emptyWeightGrams: 150 };
  test("one parcel: the units' weights plus the box's empty weight, and the box's size when an item is not measured", () => {
    const packed = buildCheckoutParcels([line({ quantity: 2 }), line({ title: "Mug", weightGrams: 400 })], box, "CAD")!;
    assert.deepEqual(packed.parcels, [{ weightGrams: 2 * 200 + 400 + 150, lengthMm: 300, widthMm: 200, heightMm: 100 }]);
    assert.equal(packed.customs, undefined);
  });
  test("measured units are stacked (largest long and middle sides, short sides added), weightless carts weigh at least 1 gram", () => {
    const packed = buildCheckoutParcels([
      line({ quantity: 2, lengthMm: 100, widthMm: 250, heightMm: 20 }), line({ weightGrams: null, lengthMm: 50, widthMm: 300, heightMm: 10 }),
    ], null, "CAD")!;
    assert.deepEqual(packed.parcels, [{ weightGrams: 400, lengthMm: 300, widthMm: 100, heightMm: 2 * 20 + 10 }]);
    assert.deepEqual(buildCheckoutParcels([line({ weightGrams: 0 })], null, "CAD")!.parcels, [{ weightGrams: 1 }]);
  });
  test("a partly measured cart with no default box is sent with no size (all three sides or none), and digital lines are left out", () => {
    const packed = buildCheckoutParcels([line({ lengthMm: 100, widthMm: 100, heightMm: 100 }), line(), line({ requiresShipping: false, weightGrams: 9999 })], null, "CAD")!;
    assert.deepEqual(packed.parcels, [{ weightGrams: 400 }]);
    assert.equal(buildCheckoutParcels([line({ requiresShipping: false })], box, "CAD"), null);
  });
  test("the destination selects the customs code for outbound and return parcels", () => {
    const items = [line({ hsCode: "610910", countryHsCodes: { US: "6109100010" } })];
    const outbound = buildCheckoutParcels(items, box, "CAD", { origin: RATE_ORIGIN, destination: RATE_DESTINATION });
    const inbound = buildCheckoutParcels(items, box, "CAD", { origin: RATE_DESTINATION, destination: RATE_ORIGIN });
    assert.equal(outbound?.customs?.[0].hsCode, "6109100010");
    assert.equal(inbound?.customs?.[0].hsCode, "610910");
  });

  test("crossing a border adds customs from the variants' HS code and country of origin and the unit price; a domestic route has none", () => {
    const lines = [line({ quantity: 3, hsCode: "6109.10", countryOfOrigin: "PT" }), line({ title: "  ", weightGrams: 0, unitMinor: 900 })];
    const packed = buildCheckoutParcels(lines, box, "CAD", { origin: RATE_ORIGIN, destination: RATE_DESTINATION })!;
    assert.deepEqual(packed.customs, [
      { description: "Cotton tee", quantity: 3, weightGrams: 200, valueMinor: 2500, currency: "CAD", hsCode: "6109.10", countryOfOrigin: "PT" },
      { description: "Merchandise", quantity: 1, weightGrams: 1, valueMinor: 900, currency: "CAD" },
    ]);
    const reject = (m: string): never => { throw new Error(m); };
    validateParcel(packed.parcels[0], reject);
    validateCustoms(packed.customs, reject);
    assert.equal(buildCheckoutParcels(lines, box, "CAD", { origin: RATE_ORIGIN, destination: RATE_ORIGIN })!.customs, undefined);
  });
});

describe("ratePortFromSettings and labelPortFromSettings", () => {
  test("off unless a provider and its sealed key are set; ShipEngine also needs a carrier account", () => {
    assert.equal(ratePortFromSettings(settings({})), null);
    assert.equal(ratePortFromSettings(settings({ rateProvider: "none", shipengineApiKey: "k" })), null);
    assert.equal(ratePortFromSettings(settings({ rateProvider: "shipengine", rateCarrierIds: "se-1" })), null);
    assert.equal(ratePortFromSettings(settings({ rateProvider: "shipengine", shipengineApiKey: "k" })), null);
    assert.equal(ratePortFromSettings(settings({ rateProvider: "easypost", shipengineApiKey: "k" })), null);
    assert.ok(ratePortFromSettings(settings({ rateProvider: "shipengine", shipengineApiKey: "k", rateCarrierIds: "se-1" })) instanceof ShipEngineRatesLabels);
    assert.ok(ratePortFromSettings(settings({ rateProvider: "easypost", easypostApiKey: "k" })) instanceof EasyPostRatesLabels);
    assert.ok(labelPortFromSettings(settings({ rateProvider: "easypost", easypostApiKey: "k" })) instanceof EasyPostRatesLabels);
    assert.equal(labelPortFromSettings(settings({ rateProvider: "none", easypostApiKey: "k" })), null);
  });

  test("a shop's settings never name the provider's host: only the caller's baseUrls reach the mock", async () => {
    reset();
    // Whatever a shop stores under a host-like name is not a setting (ignored), so the adapter keeps the provider's real host; asked to quote
    // with no baseUrls, it would go to api.shipengine.com, which the guarded fetch refuses.
    const shop = expandSettings({ "shipping.rateProvider": "shipengine", "shipping.shipengineApiKey": "k", "shipping.rateCarrierIds": "se-1", "shipping.shipengineBaseUrl": baseUrl, "shipping.baseUrl": baseUrl });
    assert.equal((shop.shipping as Record<string, unknown>).shipengineBaseUrl, undefined);
    refused.length = 0;
    await assert.rejects(ratePortFromSettings(shop)!.quoteRates(rateRequest({ currency: "CAD" })));
    assert.equal(state.calls, 0);
    assert.deepEqual(refused.map((u) => new URL(u).host), ["api.shipengine.com"]);
    const quotes = await ratePortFromSettings(shop, { baseUrls })!.quoteRates(rateRequest({ currency: "CAD" }));
    assert.deepEqual(quotes.map((q) => q.amountMinor), [758, 1250]);
    assert.equal(state.calls, 1);
    assert.deepEqual(state.bodies[0].rate_options.carrier_ids, ["se-1"]);
  });
});

describe("quoteLiveCheckoutRates: live within the deadline, else the shop's own rates, never a throw", () => {
  const logs: Json[] = [];
  let restore: () => void;
  before(() => { restore = setLogSink((text) => { logs.push(JSON.parse(text)); }); });
  after(() => restore());
  const ports = {
    shipengine: () => new ShipEngineRatesLabels({ apiKey: "se_secret_key_value", baseUrl, carriers: { usps: "se-usps" } }),
    easypost: () => new EasyPostRatesLabels({ apiKey: "ep_secret_key_value", baseUrl }),
  };

  for (const [provider, make] of Object.entries(ports)) {
    test(`${provider}: live quotes, cheapest first, in whole minor units`, async () => {
      reset();
      const out = await quoteLiveCheckoutRates(make(), rateRequest({ currency: "CAD" }), { orgId: "org-1" });
      assert.equal(out.live, true);
      assert.deepEqual(out.live && out.quotes.map((q) => [q.carrierCode, q.amountMinor]), [["usps", 758], ["ups", 1250]]);
      const zone = liveZone(out.live ? out.quotes : [], "us");
      assert.deepEqual(zone.countries, ["US"]);
      assert.deepEqual(zone.rates.map((r) => [r.kind, r.amountMinor]), [["flat", 758n], ["flat", 1250n]]);
      assert.ok(zone.rates.every((r) => r.id.startsWith(`live:${provider}:`)));
    });

    test(`${provider}: the 1.5 s default deadline gives the shop's own rates when the provider stalls`, async () => {
      reset("stall");
      logs.length = 0;
      const started = Date.now();
      const out = await quoteLiveCheckoutRates(make(), rateRequest({ currency: "CAD" }), { orgId: "org-stall" });
      const took = Date.now() - started;
      assert.deepEqual(out, { live: false, reason: "timeout" });
      assert.ok(took >= 1400 && took < 2500, `waited ${took} ms`);
      const warning = logs.find((l) => l.event === "shipping.live_rates_fallback");
      assert.deepEqual([warning?.level, warning?.orgId, warning?.provider, warning?.reason, warning?.timeoutMs], ["warn", "org-stall", provider, "timeout", 1500]);
      assert.doesNotMatch(JSON.stringify(logs), /secret_key_value/);
    });

    test(`${provider}: an outage, a rate limit, a refusal and no rates all fall back, logged with their reason`, async () => {
      for (const [mode, reason] of [["500", "unavailable"], ["429", "rate_limited"], ["400", "provider_rejected"], ["empty", "no_rates"]] as const) {
        reset(mode);
        logs.length = 0;
        assert.deepEqual(await quoteLiveCheckoutRates(make(), rateRequest({ currency: "CAD" }), { orgId: "org-2", timeoutMs: 1000 }), { live: false, reason }, mode);
        assert.equal(logs.filter((l) => l.event === "shipping.live_rates_fallback" && l.reason === reason).length, 1, mode);
      }
      assert.doesNotMatch(JSON.stringify(logs), /secret_key_value/);
    });
  }

  test("a request the port refuses as malformed (no parcel) falls back too, and never reaches the provider", async () => {
    reset();
    assert.deepEqual(await quoteLiveCheckoutRates(ports.easypost(), rateRequest({ parcels: [] }), { orgId: "org-3" }), { live: false, reason: "rejected" });
    assert.equal(state.calls, 0);
  });

  test("customs and variant dimensions reach the provider as built", async () => {
    reset();
    const packed = buildCheckoutParcels([line({ quantity: 2, lengthMm: 300, widthMm: 200, heightMm: 50, hsCode: "6109.10", countryOfOrigin: "PT" })], null, "CAD", { origin: RATE_ORIGIN, destination: RATE_DESTINATION })!;
    const out = await quoteLiveCheckoutRates(ports.shipengine(), { origin: RATE_ORIGIN, destination: RATE_DESTINATION, currency: "CAD", ...packed }, { orgId: "org-4" });
    assert.equal(out.live, true);
    const sent = state.bodies[0].shipment;
    assert.deepEqual(sent.packages[0].weight, { value: 400, unit: "gram" });
    assert.deepEqual([sent.packages[0].dimensions.length, sent.packages[0].dimensions.width, sent.packages[0].dimensions.height], [30, 20, 10]);
    assert.equal(sent.customs.customs_items[0].harmonized_tariff_code, "6109.10");
    assert.equal(sent.customs.customs_items[0].country_of_origin, "PT");
  });
});

describe("checkout start with live rates", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Awaited<ReturnType<typeof seedShop>>;
  let restoreSettings: () => void;
  let restoreLog: () => void;
  let shopSettings: ShopSettings = settings({});
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("live_rates_checkout");
    shop = await seedShop(t.db, { stockA: 50, stockB: 50 });
    // The shop ships from Toronto, with zones of its own for the US and Canada.
    await t.pool.query(`update base.cm__locations set address = '{"address1":"500 King St W","city":"Toronto","provinceCode":"ON","zip":"M5V 1L9","countryCode":"CA"}' where org_id = $1`, [shop.orgId]);
    await t.pool.query(`insert into base.cm__shipping_zones (org_id, id, name, countries) values ($1, gen_random_uuid(), 'US', '{US}'), ($1, gen_random_uuid(), 'Canada', '{CA}')`, [shop.orgId]);
    await t.pool.query(`insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor) select org_id, gen_random_uuid(), id, 'Flat ' || name, 'flat', case name when 'US' then 1500 else 900 end from base.cm__shipping_zones where org_id = $1`, [shop.orgId]);
    await t.pool.query("update base.cm__variants set weight_grams = 250, length_mm = 300, width_mm = 200, height_mm = 40, hs_code = '6109.10', country_of_origin = 'PT' where org_id = $1", [shop.orgId]);
    restoreSettings = useSettingsSource((orgId) => (orgId === shop.orgId ? shopSettings : settings({})));
  });
  after(async () => { restoreSettings(); restoreLog(); await t.drop(); });

  const US = { address1: "1 Main St", city: "Buffalo", province: "NY", zip: "14201", country: "US", firstName: "Ada", lastName: "Lovelace" };
  const start = async (delivery: Record<string, string> | null = US) => {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 2 }], [], "ada@example.com", delivery ?? undefined);
    const deps = { paymentsShop: undefined, liveRates: { baseUrls } };
    const out = await withOrg(shop.orgId, () => prepareCheckout(t.db, deps, cart.token, cart.key));
    assert.equal(out.kind, "created");
    return (out as { checkout: Created }).checkout;
  };

  test("rateProvider none (the default): the shop's own zone, and no provider call", async () => {
    reset();
    shopSettings = settings({ easypostApiKey: "ep_key" });
    const c = await start();
    assert.deepEqual(c.offer?.options.map((o) => [o.title, o.amountMinor]), [["Flat US", "1500"]]);
    assert.equal(state.calls, 0);
  });

  test("easypost: the provider's rates are offered for the cart's parcel, with customs across the border", async () => {
    reset();
    shopSettings = settings({ rateProvider: "easypost", easypostApiKey: "ep_key" });
    const c = await start();
    assert.deepEqual(c.offer?.options.map((o) => [o.title, o.amountMinor]), [["USPS usps_priority_mail", "758"], ["UPS ups_ground", "1250"]]);
    assert.equal(c.shippingMinor, 758n);
    assert.deepEqual(c.offer?.countries, ["US"]);
    assert.equal(state.calls, 1);
    const shipment = state.bodies[0].shipment;
    assert.equal(shipment.to_address.country, "US");
    assert.equal(shipment.from_address.country, "CA");
    assert.equal(shipment.customs_info.customs_items.length, 2);
    assert.equal(shipment.customs_info.customs_items[0].hs_tariff_number, "6109.10");
  });

  test("shipengine stalls past the shop's deadline: checkout answers with the shop's own rates in time", async () => {
    reset("stall");
    shopSettings = settings({ rateProvider: "shipengine", shipengineApiKey: "se_key", rateCarrierIds: "se-1", liveRateTimeoutMs: "300" });
    const started = Date.now();
    const c = await start();
    assert.ok(Date.now() - started < 2000);
    assert.deepEqual(c.offer?.options.map((o) => [o.title, o.amountMinor]), [["Flat US", "1500"]]);
    assert.equal(state.calls, 1);
  });

  test("no transaction is open while the provider is asked: no session of the database sits idle in transaction", async () => {
    reset();
    shopSettings = settings({ rateProvider: "easypost", easypostApiKey: "ep_key" });
    const seen: { state: string; query: string }[][] = [];
    state.during = async () => {
      seen.push((await t.pool.query<{ state: string; query: string }>(
        "select state, query from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'")).rows);
    };
    const c = await start();
    assert.equal(state.calls, 1);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0], [], "a session held a transaction open while the carrier was asked");
    assert.deepEqual(c.offer?.options.map((o) => o.amountMinor), ["758", "1250"]);
  });

  test("a cart changed while the provider was asked is priced on the shop's own rates, never on a quote for another cart", async () => {
    reset();
    shopSettings = settings({ rateProvider: "easypost", easypostApiKey: "ep_key" });
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com", US);
    state.during = async () => {
      await t.pool.query("update base.cm__cart_lines set quantity = 3 where org_id = $1 and cart_id = $2", [shop.orgId, cart.id]);
      await t.pool.query("update base.cm__carts set version = version + 1 where org_id = $1 and id = $2", [shop.orgId, cart.id]);
    };
    const out = await withOrg(shop.orgId, () => prepareCheckout(t.db, { paymentsShop: undefined, liveRates: { baseUrls } }, cart.token, cart.key));
    assert.equal(state.calls, 1);
    const c = (out as { checkout: Created }).checkout;
    assert.deepEqual(c.offer?.options.map((o) => [o.title, o.amountMinor]), [["Flat US", "1500"]]);
    assert.equal(c.lines[0].quantity, 3);
  });

  test("opening the same cart's checkout twice keeps live rates: the release that bumps carts.version is not a cart change", async () => {
    reset();
    shopSettings = settings({ rateProvider: "easypost", easypostApiKey: "ep_key" });
    const unused: string[] = [];
    const restore = setLogSink((text) => { if (text.includes("shipping.live_rates_unused")) unused.push(text); });
    try {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com", US);
      const deps = { paymentsShop: undefined, liveRates: { baseUrls } };
      const version = async () => (await t.pool.query<{ version: number }>("select version from base.cm__carts where org_id = $1 and id = $2", [shop.orgId, cart.id])).rows[0].version;
      // Each start comes after the last one's in-flight window (IN_FLIGHT_SECONDS), as a shopper's reload would: the open checkout is released.
      let clock = Date.now();
      const open = async () => {
        clock += (IN_FLIGHT_SECONDS + 1) * 1000;
        const at = new Date(clock);
        const out = await withOrg(shop.orgId, () => prepareCheckout(t.db, deps, cart.token, cart.key, {}, () => at));
        assert.equal(out.kind, "created");
        return (out as { checkout: Created }).checkout;
      };
      const first = await open();
      const before = await version();
      // A reload: the open checkout is released (carts.version + 1) and replaced, with the quote asked before the release.
      const second = await open();
      assert.ok(await version() > before, "the second start did not release the first checkout");
      assert.notEqual(second.checkoutId, first.checkoutId);
      assert.equal(state.calls, 2);
      for (const c of [first, second]) {
        assert.deepEqual(c.offer?.options.map((o) => [o.title, o.amountMinor]), [["USPS usps_priority_mail", "758"], ["UPS ups_ground", "1250"]]);
        assert.equal(c.shippingMinor, 758n);
      }
      assert.deepEqual(unused, []);

      // A real edit between the quote and the transaction still discards it: a line's quantity, then the delivery address.
      const edits = [
        "update base.cm__cart_lines set quantity = quantity + 1 where org_id = $1 and cart_id = $2",
        `update base.cm__carts set delivery_address = jsonb_set(delivery_address, '{zip}', '"14202"') where org_id = $1 and id = $2`,
      ];
      for (const edit of edits) {
        reset();
        unused.length = 0;
        state.during = async () => { await t.pool.query(edit, [shop.orgId, cart.id]); };
        const c = await open();
        assert.equal(state.calls, 1);
        assert.deepEqual(c.offer?.options.map((o) => [o.title, o.amountMinor]), [["Flat US", "1500"]], edit);
        assert.equal(unused.length, 1, edit);
        assert.match(unused[0], /cart_changed/);
      }
    } finally {
      restore();
    }
  });

  test("a product in a US-only profile is refused for Germany even when the carrier would quote it, and the carrier is not asked", async () => {
    reset();
    shopSettings = settings({ rateProvider: "shipengine", shipengineApiKey: "se_key", rateCarrierIds: "se-1" });
    // The general profile ships to Germany; the hazmat profile, which holds the cart's product, only to the US.
    const { rows: [europe] } = await t.pool.query<{ id: string }>("insert into base.cm__shipping_zones (org_id, id, name, countries) values ($1, gen_random_uuid(), 'Europe', '{DE}') returning id", [shop.orgId]);
    await t.pool.query("insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor) values ($1, gen_random_uuid(), $2, 'Flat Europe', 'flat', 2500)", [shop.orgId, europe.id]);
    const { rows: [hazmat] } = await t.pool.query<{ id: string }>("insert into base.cm__shipping_profiles (org_id, id, name) values ($1, gen_random_uuid(), 'Hazmat Domestic Only') returning id", [shop.orgId]);
    const { rows: [domestic] } = await t.pool.query<{ id: string }>("insert into base.cm__shipping_zones (org_id, id, name, countries, profile_id) values ($1, gen_random_uuid(), 'Hazmat US', '{US}', $2) returning id", [shop.orgId, hazmat.id]);
    await t.pool.query("insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor) values ($1, gen_random_uuid(), $2, 'Hazmat ground', 'flat', 4000)", [shop.orgId, domestic.id]);
    await t.pool.query("insert into base.cm__shipping_profile_products (org_id, profile_id, product_id) select org_id, $2, product_id from base.cm__variants where org_id = $1 and id = $3", [shop.orgId, hazmat.id, shop.A.id]);
    try {
      const DE = { address1: "Unter den Linden 1", city: "Berlin", zip: "10117", country: "DE", firstName: "Ada", lastName: "Lovelace" };
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com", DE);
      await assert.rejects(withOrg(shop.orgId, () => prepareCheckout(t.db, { paymentsShop: undefined, liveRates: { baseUrls } }, cart.token, cart.key)),
        (e: unknown) => e instanceof CheckoutRefused && e.reason === "unavailable" && /do not ship to DE/.test(e.message));
      assert.equal(state.calls, 0, "the carrier was asked for a destination the shop's profiles do not ship to");
      // The same cart to the US, which the hazmat profile ships to, is quoted live.
      const c = await start();
      assert.equal(state.calls, 1);
      assert.deepEqual(c.offer?.options.map((o) => o.amountMinor), ["758", "1250"]);
    } finally {
      await t.pool.query("delete from base.cm__shipping_profiles where org_id = $1 and id = $2", [shop.orgId, hazmat.id]);
      await t.pool.query("delete from base.cm__shipping_zones where org_id = $1 and id = $2", [shop.orgId, europe.id]);
    }
  });

  test("an agent's direct completion on a live-rate shop pays the static option it was quoted, and refuses one no longer offered", async () => {
    shopSettings = settings({ rateProvider: "easypost", easypostApiKey: "ep_key" });
    const { rows: [usRate] } = await t.pool.query<{ id: string }>("select r.id from base.cm__shipping_rates r join base.cm__shipping_zones z on z.org_id = r.org_id and z.id = r.zone_id where r.org_id = $1 and z.name = 'US'", [shop.orgId]);
    const deps = { paymentsShop: undefined, liveRates: { baseUrls } } as unknown as CheckoutDeps;
    const complete = async (selectedShippingOptionId: string) => {
      const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }], [], "ada@example.com", US);
      const charged: { amountMinor: bigint; shippingMinor: bigint; options: string[] }[] = [];
      const outcome = await withOrg(shop.orgId, () => completeDirectSession(t.db, deps, {
        token: cart.token, key: cart.key, source: "acp", selectedShippingOptionId, buyer: { email: "ada@example.com" }, payment: null, idempotencyKey: `agent-${cart.id}`,
        charge: async ({ checkout, amountMinor, currency }) => {
          charged.push({ amountMinor, shippingMinor: checkout.shippingMinor, options: checkout.offer?.options.map((o) => o.id) ?? [] });
          return { id: "pi_declined", status: "requires_payment_method", amount: Number(amountMinor), amountReceived: 0, currency: currency.toLowerCase(), chargeId: null, clientSecret: null, declineCode: "card_declined" };
        },
      }));
      return { outcome, charged };
    };
    reset();
    const kept = await complete(usRate.id);
    assert.equal(state.calls, 0, "a direct completion must not ask for live rates it never showed the agent");
    assert.equal(kept.charged.length, 1);
    assert.equal(kept.charged[0].shippingMinor, 1500n);
    assert.equal(kept.charged[0].options[0], usRate.id);
    reset();
    const gone = await complete("live:easypost:rate_1");
    assert.deepEqual([gone.outcome.kind, (gone.outcome as { reason?: string }).reason], ["refused", "shipping_option_changed"]);
    assert.equal(gone.charged.length, 0, "nothing is charged for an option the agent did not choose");
    assert.equal(state.calls, 0);
  });

  test("no delivery address yet: the shop's own rates, and the provider is not asked", async () => {
    reset();
    shopSettings = settings({ rateProvider: "easypost", easypostApiKey: "ep_key" });
    const c = await start(null);
    assert.equal(state.calls, 0);
    assert.deepEqual(c.offer?.options.map((o) => [o.title, o.amountMinor]), [["Flat Canada", "900"]]);
  });
});
