// ShipEngine adapter against a local node:http mock of the ShipEngine API. Every request is held to the mock's origin: nothing leaves the machine.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { labelContract, labelRequest } from "../label-contract.ts";
import { LabelPortError } from "../label-port.ts";
import { rateContract, rateRequest } from "../rate-contract.ts";
import type { ScriptedRate } from "../rate-contract.ts";
import { quoteRatesWithFallback, ShippingRatePortError, toMinorUnits } from "../rate-port.ts";
import type { RateQuote, ShippingRatePort } from "../rate-port.ts";
import { ShipEngineRatesLabels } from "./shipengine-rates-labels.ts";

type Json = Record<string, any>;
type State = {
  rates: ScriptedRate[]; calls: number; stalled: boolean; purchases: number; seq: number; misroute?: boolean; lookupBlind?: boolean;
  rateIndex: Map<string, { shipmentId: string; rate: ScriptedRate }>; labels: Map<string, Json>; shipments: Map<string, Json>; usedRates: Set<string>;
  requests: { method: string; path: string; headers: IncomingMessage["headers"]; body: Json }[];
};
const states = new Map<string, State>();
const hanging: ServerResponse[] = [];
let keySeq = 0;

const reply = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const read = async (req: IncomingMessage): Promise<Json> => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://mock");
  const body = await read(req);
  const key = String(req.headers["api-key"] ?? "");
  if (key === "se_status_429") return reply(res, 429, { errors: [{ message: "Too many requests" }] });
  if (key === "se_status_500") return reply(res, 500, { errors: [{ message: "Internal error" }] });
  const state = states.get(key);
  if (!state) return reply(res, 401, { errors: [{ error_code: "unauthorized", message: `The API key '${key}' is invalid` }] });
  state.requests.push({ method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, body });
  const origin = `http://${req.headers.host}`;
  const shipmentByExternal = (external: string) => [...state.shipments.values()].find((s) => s.external_shipment_id === external);
  const route = `${req.method} ${url.pathname}`;
  let m: RegExpExecArray | null;

  if (route === "POST /v1/rates") {
    state.calls++;
    if (state.stalled) return void hanging.push(res);
    if (!body.rate_options?.carrier_ids?.length || body.shipment?.packages?.[0]?.weight?.unit !== "gram") return reply(res, 400, { errors: [{ message: "bad rate request" }] });
    if (body.rate_options.carrier_ids.includes("se-deactivated")) return reply(res, 400, { errors: [{ error_code: "invalid_identifier", message: "carrier_id se-deactivated is not active" }] });
    const shipmentId = `se-shp-${++state.seq}`;
    state.shipments.set(shipmentId, { shipment_id: shipmentId, external_shipment_id: body.shipment.external_shipment_id ?? null, ship_to: body.shipment.ship_to, ship_from: body.shipment.ship_from, packages: body.shipment.packages });
    const rates = state.rates.map((r) => {
      const rateId = `se-rate-${++state.seq}`;
      state.rateIndex.set(rateId, { shipmentId, rate: r });
      return {
        rate_id: rateId, rate_type: "shipment", carrier_id: `se-${r.carrierCode}`, carrier_code: r.carrierCode, carrier_friendly_name: r.carrierCode.toUpperCase(),
        service_code: r.serviceCode, service_type: r.serviceCode.replace(/_/g, " "), shipping_amount: { currency: r.currency.toLowerCase(), amount: Number(r.amount) },
        insurance_amount: { currency: r.currency.toLowerCase(), amount: 0.0 }, confirmation_amount: { currency: r.currency.toLowerCase(), amount: 0.0 },
        other_amount: { currency: r.currency.toLowerCase(), amount: 0.0 }, delivery_days: r.estimatedDays ?? null, guaranteed_service: false,
        estimated_delivery_date: r.estimatedDays ? "2026-12-22T00:00:00Z" : null, validation_status: "valid", error_messages: [],
      };
    });
    rates.push({ rate_id: "se-rate-broken", carrier_code: "ups", service_code: "ups_next_day_air", shipping_amount: { currency: "usd", amount: 0.01 }, validation_status: "invalid", error_messages: ["no service to this address"] } as any);
    return reply(res, 200, { rate_response: { shipment_id: shipmentId, status: "completed", rates, invalid_rates: [], errors: [] } });
  }

  const makeLabel = (shipmentId: string, rate: ScriptedRate | undefined, opts: Json): Json => {
    const external: string | null = state.shipments.get(shipmentId)?.external_shipment_id ?? null;
    state.purchases++;
    const labelId = `se-lbl-${++state.seq}`;
    const format = opts.label_format ?? "pdf";
    const file = (ext: string) => (external === "evil-js" ? "javascript:alert(1)" : external === "evil-http" ? `http://evil.example/${labelId}.${ext}` : external === "cdn-https" ? `https://cdn.example/${labelId}.${ext}` : `${origin}/download/${labelId}.${ext}`);
    const label = {
      label_id: labelId, status: "completed", shipment_id: shipmentId, external_shipment_id: external, external_label_id: opts.external_label_id ?? null, tracking_number: `94001118992231974${String(state.seq).padStart(5, "0")}`,
      carrier_code: "stamps_com", service_code: rate?.serviceCode ?? "usps_priority_mail", is_return_label: opts.is_return_label === true, voided: false, label_format: format,
      label_download: { href: file(format), pdf: file("pdf"), png: file("png"), zpl: file("zpl") },
      shipment_cost: external === "no-cost" ? null : { currency: (rate?.currency ?? "USD").toLowerCase(), amount: Number(rate?.amount ?? "7.58") }, tracking_status: "unknown",
    };
    state.labels.set(labelId, label);
    return label;
  };

  if (route === "POST /v1/labels") {
    const external = body.shipment?.external_shipment_id ?? null;
    if (external && shipmentByExternal(external)) return reply(res, 409, { errors: [{ error_code: "duplicate_external_shipment_id", message: "external_shipment_id already exists" }] });
    if (!body.shipment?.carrier_id || !body.shipment?.service_code) return reply(res, 400, { errors: [{ message: "carrier_id and service_code are required" }] });
    const rate = state.rates.find((r) => r.serviceCode === body.shipment.service_code);
    const shipmentId = `se-shp-${++state.seq}`;
    state.shipments.set(shipmentId, { shipment_id: shipmentId, external_shipment_id: external });
    return reply(res, 200, makeLabel(shipmentId, rate, body));
  }
  if ((m = /^POST \/v1\/labels\/rates\/([^/]+)$/.exec(route))) {
    const found = state.rateIndex.get(decodeURIComponent(m[1]));
    if (!found) return reply(res, 404, { errors: [{ message: "rate not found" }] });
    if (state.usedRates.has(m[1])) return reply(res, 400, { errors: [{ error_code: "invalid_status", message: "This rate has already been purchased" }] });
    state.usedRates.add(m[1]);
    return reply(res, 200, makeLabel(found.shipmentId, found.rate, body));
  }
  if ((m = /^GET \/v1\/rates\/([^/]+)$/.exec(route))) {
    const found = state.rateIndex.get(decodeURIComponent(m[1]));
    return found ? reply(res, 200, { rate_id: m[1], shipment_id: found.shipmentId }) : reply(res, 404, { errors: [{ message: "not found" }] });
  }
  if ((m = /^GET \/v1\/labels\/external_shipment_id\/([^/]+)$/.exec(route))) {
    const shipment = state.lookupBlind ? undefined : shipmentByExternal(decodeURIComponent(m[1]));
    const label = shipment && [...state.labels.values()].reverse().find((l) => l.shipment_id === shipment.shipment_id);
    if (label && state.misroute) return reply(res, 200, { ...label, external_shipment_id: "someone-else", external_label_id: null });
    return label ? reply(res, 200, label) : reply(res, 404, { errors: [{ message: "not found" }] });
  }
  if ((m = /^(GET|PUT) \/v1\/shipments\/([^/]+)$/.exec(route))) {
    const shipment = state.shipments.get(decodeURIComponent(m[2]));
    if (!shipment) return reply(res, 404, { errors: [{ message: "not found" }] });
    if (m[1] === "GET") return reply(res, 200, shipment);
    if ([...state.labels.values()].some((l) => l.shipment_id === shipment.shipment_id)) return reply(res, 409, { errors: [{ error_code: "invalid_status", message: "the shipment has a label and cannot be updated" }] });
    const held = body.external_shipment_id ? shipmentByExternal(body.external_shipment_id) : undefined;
    if (held && held !== shipment) return reply(res, 400, { errors: [{ error_code: "duplicate_external_shipment_id", message: "external_shipment_id already exists" }] });
    shipment.external_shipment_id = body.external_shipment_id ?? null;
    return reply(res, 200, shipment);
  }
  if (route === "GET /v1/labels") {
    const shipmentId = url.searchParams.get("shipment_id");
    return reply(res, 200, { labels: [...state.labels.values()].filter((l) => l.shipment_id === shipmentId).reverse(), total: 0, page: 1, pages: 1 });
  }
  if ((m = /^GET \/v1\/labels\/([^/]+)$/.exec(route))) {
    const label = state.labels.get(decodeURIComponent(m[1]));
    return label ? reply(res, 200, label) : reply(res, 404, { errors: [{ message: "not found" }] });
  }
  if ((m = /^PUT \/v1\/labels\/([^/]+)\/void$/.exec(route))) {
    const label = state.labels.get(decodeURIComponent(m[1]));
    if (!label) return reply(res, 404, { errors: [{ message: "not found" }] });
    if (label.tracking_status !== "unknown") return reply(res, 200, { approved: false, message: "The label has been scanned by the carrier and cannot be voided" });
    if (label.void_refusal) return reply(res, 200, { approved: false, message: label.void_refusal });
    label.voided = true;
    label.status = "voided";
    return reply(res, 200, { approved: true, message: "Request for refund submitted." });
  }
  reply(res, 404, { errors: [{ message: `no route ${route}` }] });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// No request leaves for anywhere but the mock (and a closed local port, to see an unreachable provider).
const CLOSED = "http://127.0.0.1:1";
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const target = String(input instanceof Request ? input.url : input);
  if (!target.startsWith(`${baseUrl}/`) && !target.startsWith(`${CLOSED}/`)) throw new Error(`a test tried to reach ${target}`);
  return realFetch(input, init);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
  for (const res of hanging) res.destroy();
  server.closeAllConnections();
  server.close();
});

const DEFAULT_RATES: ScriptedRate[] = [
  { carrierCode: "usps", serviceCode: "usps_priority_mail", amount: "7.58", currency: "USD", estimatedDays: 2 },
  { carrierCode: "ups", serviceCode: "ups_ground", amount: "12.50", currency: "USD", estimatedDays: 5 },
];
const CARRIERS = { usps: "se-usps", ups: "se-ups", fedex: "se-fedex" };
function fresh(rates: ScriptedRate[] = DEFAULT_RATES, extra: Partial<ConstructorParameters<typeof ShipEngineRatesLabels>[0]> = {}) {
  const key = `se_test_${++keySeq}_secret`;
  const state: State = { rates, calls: 0, stalled: false, purchases: 0, seq: 0, rateIndex: new Map(), labels: new Map(), shipments: new Map(), usedRates: new Set(), requests: [] };
  states.set(key, state);
  return { key, state, port: new ShipEngineRatesLabels({ apiKey: key, baseUrl, carriers: CARRIERS, ...extra }) };
}

rateContract("shipengine", (rates) => {
  const { port, state } = fresh(rates);
  return { port, calls: () => state.calls, stall: () => { state.stalled = true; } };
});

labelContract("shipengine", () => {
  const { port, state } = fresh();
  return {
    port, rates: port, purchases: () => state.purchases,
    ship: (labelId) => { state.labels.get(labelId)!.tracking_status = "in_transit"; },
  };
});

describe("toMinorUnits", () => {
  test("decimal text and JSON numbers become exact minor units", () => {
    assert.equal(toMinorUnits("19.99", "USD"), 1999);
    assert.equal(toMinorUnits(19.99, "USD"), 1999);
    assert.equal(toMinorUnits("0.1", "USD"), 10);
    assert.equal(toMinorUnits(0.29, "USD"), 29); // 0.29 * 100 is 28.999999999999996 in floating point
    assert.equal(toMinorUnits("9.370", "USD"), 937);
    assert.equal(toMinorUnits("1000", "JPY"), 1000);
    assert.equal(toMinorUnits("1000.00", "JPY"), 1000);
    assert.equal(toMinorUnits("4.10", "CAD"), 410);
  });
  test("an amount it cannot read exactly is refused, never rounded", () => {
    for (const [amount, currency] of [["9.375", "USD"], ["-1.00", "USD"], ["1e3", "USD"], ["abc", "USD"], ["", "USD"], ["10.5", "JPY"], [1e21, "USD"]] as const) {
      assert.throws(() => toMinorUnits(amount, currency), RangeError, `${amount} ${currency}`);
    }
  });
  test("KWD and the other three-decimal currencies are refused: Commerce does not hold them yet (src/money/currencies.ts)", () => {
    assert.throws(() => toMinorUnits("12.345", "KWD"), RangeError);
    assert.throws(() => toMinorUnits("12.345", "BHD"), RangeError);
  });
});

describe("quoteRatesWithFallback", () => {
  const FLAT: RateQuote[] = [{ provider: "flat", rateId: "flat", carrierCode: "flat", carrierName: "Flat", serviceCode: "standard", serviceName: "Standard", amountMinor: 999, currency: "USD", estimatedDays: null, deliveryDate: null, guaranteed: false }];
  const failing = (error: unknown): ShippingRatePort => ({ provider: "failing", quoteRates: async () => { throw error; } });
  test("a provider that is down, rate limited, refusing or aborted gives the fallback with the reason", async () => {
    assert.deepEqual(await quoteRatesWithFallback(failing(new ShippingRatePortError("unavailable", "down")), rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "unavailable" });
    assert.deepEqual(await quoteRatesWithFallback(failing(new ShippingRatePortError("rate_limited", "slow down")), rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "rate_limited" });
    assert.deepEqual(await quoteRatesWithFallback(failing(new ShippingRatePortError("provider_rejected", "bad carrier")), rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "provider_rejected" });
    assert.deepEqual(await quoteRatesWithFallback(failing(new DOMException("aborted", "AbortError")), rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "timeout" });
    assert.deepEqual(await quoteRatesWithFallback(failing(new DOMException("too slow", "TimeoutError")), rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "timeout" });
  });
  test("a bug in an adapter is thrown, never hidden behind the fallback, even when it throws synchronously", async () => {
    await assert.rejects(quoteRatesWithFallback(failing(new TypeError("bug")), rateRequest(), FLAT), TypeError);
    await assert.rejects(quoteRatesWithFallback(failing(new ReferenceError("bug")), rateRequest(), FLAT), ReferenceError);
    const sync: ShippingRatePort = { provider: "sync", quoteRates: () => { throw new TypeError("sync bug"); } };
    await assert.rejects(quoteRatesWithFallback(sync, rateRequest(), FLAT), TypeError);
    await assert.rejects(quoteRatesWithFallback(failing(new ShippingRatePortError("rejected", "bad request")), rateRequest(), FLAT), (e: unknown) => e instanceof ShippingRatePortError && e.code === "rejected");
  });
  test("a deadline that is not a positive number of milliseconds is refused before anything is asked", async () => {
    const { port, state } = fresh();
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) await assert.rejects(quoteRatesWithFallback(port, rateRequest(), FLAT, bad), RangeError, String(bad));
    assert.equal(state.calls, 0);
  });
  test("a carrier id ShipEngine refuses is provider_rejected, and checkout gets the fallback", async () => {
    const { port } = fresh();
    await assert.rejects(port.quoteRates(rateRequest({ carrierIds: ["se-deactivated"] })), (e: unknown) => e instanceof ShippingRatePortError && e.code === "provider_rejected");
    assert.deepEqual(await quoteRatesWithFallback(port, rateRequest({ carrierIds: ["se-deactivated"] }), FLAT), { quotes: FLAT, fellBack: true, reason: "provider_rejected" });
  });
  test("the deadline aborts the provider's request", async () => {
    const { port, state } = fresh();
    state.stalled = true;
    const started = Date.now();
    assert.deepEqual(await quoteRatesWithFallback(port, rateRequest(), FLAT, 80), { quotes: FLAT, fellBack: true, reason: "timeout" });
    assert.ok(Date.now() - started < 1000);
  });
  test("the adapter's own deadline is a timeout", async () => {
    const { port, state } = fresh(DEFAULT_RATES, { rateTimeoutMs: 60 });
    state.stalled = true;
    await assert.rejects(port.quoteRates(rateRequest()), (e: unknown) => e instanceof ShippingRatePortError && e.code === "timeout");
  });
});

describe("the ShipEngine wire", () => {
  test("rates are asked in grams and centimetres of the configured carriers, with customs, under the API-Key header", async () => {
    const { port, state, key } = fresh();
    await port.quoteRates(rateRequest({ customs: [{ description: "Cotton tee", quantity: 2, weightGrams: 200, valueMinor: 2500, currency: "USD", hsCode: "6109.10", countryOfOrigin: "CA" }] }));
    const sent = state.requests[0];
    assert.equal(sent.headers["api-key"], key);
    assert.deepEqual(sent.body.rate_options.carrier_ids, ["se-usps", "se-ups", "se-fedex"]);
    assert.deepEqual(sent.body.shipment.packages, [{ weight: { value: 750, unit: "gram" }, dimensions: { unit: "centimeter", length: 30, width: 20, height: 10 } }]);
    assert.equal(sent.body.shipment.ship_from.country_code, "CA");
    assert.equal(sent.body.shipment.ship_to.state_province, "NY");
    assert.deepEqual(sent.body.shipment.customs.customs_items[0], {
      description: "Cotton tee", quantity: 2, value: { currency: "usd", amount: 25 }, weight: { value: 200, unit: "gram" }, harmonized_tariff_code: "6109.10", country_of_origin: "CA",
    });
  });

  test("a request's carrier ids replace the configured ones; rates with errors are left out", async () => {
    const { port, state } = fresh();
    const quotes = await port.quoteRates(rateRequest({ carrierIds: ["se-only"] }));
    assert.deepEqual(state.requests[0].body.rate_options.carrier_ids, ["se-only"]);
    assert.ok(!quotes.some((q) => q.rateId === "se-rate-broken"));
    assert.equal(quotes[0].shipmentId, "se-shp-1");
    assert.equal(quotes[0].deliveryDate, "2026-12-22T00:00:00Z");
  });

  test("a direct label sends the reference as external_shipment_id and as the Idempotency-Key", async () => {
    const { port, state } = fresh();
    await port.purchaseLabel(labelRequest({}, "ful-wire"));
    const sent = state.requests.find((r) => r.method === "POST" && r.path === "/v1/labels")!;
    assert.equal(sent.headers["idempotency-key"], "ful-wire");
    assert.equal(sent.body.shipment.external_shipment_id, "ful-wire");
    assert.equal(sent.body.shipment.carrier_id, "se-usps");
    assert.equal(sent.body.label_format, "pdf");
    assert.equal(sent.body.is_return_label, false);
  });

  test("a return label, and ZPL and PNG formats, are asked for and read back", async () => {
    const { port, state } = fresh();
    const ret = await port.purchaseLabel(labelRequest({}, "ret-wire", { isReturn: true, format: "zpl" }));
    const sent = state.requests.find((r) => r.method === "POST" && r.path === "/v1/labels")!;
    assert.equal(sent.body.is_return_label, true);
    assert.equal(sent.body.label_format, "zpl");
    assert.equal(ret.isReturn, true);
    assert.equal(ret.format, "zpl");
    assert.match(ret.labelUrl!, /\.zpl$/);
    const png = await port.purchaseLabel(labelRequest({}, "png-wire", { format: "png" }));
    assert.equal(png.format, "png");
    assert.match(png.labelUrl!, /\.png$/);
  });

  test("a rate is bought by its id with the reference as the Idempotency-Key and external_label_id", async () => {
    const { port, state } = fresh();
    const [quote] = await port.quoteRates(rateRequest());
    const label = await port.purchaseLabel({ reference: "ful-rate", rateId: quote.rateId, format: "zpl", isReturn: false });
    const sent = state.requests.find((r) => r.path === `/v1/labels/rates/${quote.rateId}`)!;
    assert.equal(sent.headers["idempotency-key"], "ful-rate");
    assert.equal(sent.body.external_label_id, "ful-rate");
    assert.equal(sent.body.label_format, "zpl");
    assert.equal(label.costMinor, 758);
    // A retry without the shipment id finds it through the rate.
    assert.equal((await port.purchaseLabel({ reference: "ful-rate", rateId: quote.rateId })).labelId, label.labelId);
    assert.ok(state.requests.some((r) => r.path === `/v1/rates/${quote.rateId}`));
    assert.equal(state.purchases, 1);
  });

  test("a label URL that is not https (or the mock's own origin) is never passed on", async () => {
    const { port } = fresh();
    assert.equal((await port.purchaseLabel(labelRequest({}, "evil-js"))).labelUrl, null);
    assert.equal((await port.purchaseLabel(labelRequest({}, "evil-http"))).labelUrl, null);
    assert.match((await port.purchaseLabel(labelRequest({}, "cdn-https"))).labelUrl!, /^https:\/\/cdn\.example\//);
  });

  test("a base URL that is not https is refused, except plain http on a loopback host", () => {
    for (const bad of ["http://api.shipengine.com", "http://10.0.0.5:8080", "ftp://api.shipengine.com", "https://user:pw@api.shipengine.com", "not a url"]) {
      assert.throws(() => new ShipEngineRatesLabels({ apiKey: "k", baseUrl: bad, carriers: CARRIERS }), Error, bad);
    }
    for (const ok of ["https://api.shipengine.com", "http://127.0.0.1:9", "http://localhost:9", "http://[::1]:9"]) new ShipEngineRatesLabels({ apiKey: "k", baseUrl: ok, carriers: CARRIERS });
  });

  test("a reference longer than ShipEngine's 50-character external_shipment_id is refused before any I/O", async () => {
    const { port, state } = fresh();
    await assert.rejects(port.purchaseLabel(labelRequest({}, "r".repeat(51))), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
    assert.equal(state.requests.length, 0);
    assert.equal((await port.purchaseLabel(labelRequest({}, "r".repeat(50)))).status, "purchased");
  });

  test("buying a rate looks the reference up, claims the rate's shipment for it, then buys", async () => {
    const { port, state } = fresh();
    const [quote] = await port.quoteRates(rateRequest());
    state.requests.length = 0;
    const label = await port.purchaseLabel({ reference: "ful-claim", rateId: quote.rateId, shipmentId: quote.shipmentId });
    assert.deepEqual(state.requests.map((r) => `${r.method} ${r.path}`), [
      "GET /v1/labels/external_shipment_id/ful-claim", `GET /v1/shipments/${quote.shipmentId}`, `PUT /v1/shipments/${quote.shipmentId}`, `POST /v1/labels/rates/${quote.rateId}`,
    ]);
    assert.equal(state.requests[2].body.external_shipment_id, "ful-claim");
    assert.equal(state.shipments.get(quote.shipmentId!)!.external_shipment_id, "ful-claim");
    assert.equal(label.status, "purchased");
  });

  test("a label ShipEngine returns for the reference that carries another reference is refused, and nothing is paid", async () => {
    const { port, state } = fresh();
    await port.purchaseLabel(labelRequest({}, "ful-mine"));
    state.misroute = true;
    await assert.rejects(port.purchaseLabel(labelRequest({}, "ful-mine")), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
    assert.equal(state.purchases, 1);
  });

  test("a rate bought meanwhile is read back from its shipment only as the reference's own label", async () => {
    const { port, state } = fresh();
    const [quote] = await port.quoteRates(rateRequest());
    const bought = await port.purchaseLabel({ reference: "ful-race", rateId: quote.rateId, shipmentId: quote.shipmentId });
    state.lookupBlind = true; // the reference lookup misses (eventual consistency): the duplicate answer is the guard
    const again = await port.purchaseLabel({ reference: "ful-race", rateId: quote.rateId, shipmentId: quote.shipmentId });
    assert.equal(again.labelId, bought.labelId);
    assert.ok(state.requests.some((r) => r.path.startsWith(`/v1/labels?shipment_id=${quote.shipmentId}`)));
    assert.equal(state.purchases, 1);
  });

  test("a label ShipEngine failed to make (status error) is never read as purchased", async () => {
    const { port, state } = fresh();
    const bought = await port.purchaseLabel(labelRequest({}, "ful-err"));
    state.labels.get(bought.labelId)!.status = "error";
    assert.equal((await port.getLabel(bought.labelId))?.status, "failed");
    await assert.rejects(port.purchaseLabel(labelRequest({}, "ful-err")), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
    await assert.rejects(port.voidLabel(bought.labelId), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
    assert.equal(state.purchases, 1);
  });

  test("a paid label whose cost cannot be read is purchased_unreadable with its label id, never a cost of 0", async () => {
    const { port, state } = fresh();
    const error = await port.purchaseLabel(labelRequest({}, "no-cost")).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof LabelPortError && error.code === "purchased_unreadable", String(error));
    assert.match(error.labelId ?? "", /^se-lbl-/);
    assert.ok(state.labels.has(error.labelId!));
    assert.equal(state.purchases, 1);
  });

  test("a void ShipEngine refuses for a reason other than the parcel moving is rejected, not already_shipped", async () => {
    const { port, state } = fresh();
    const bought = await port.purchaseLabel(labelRequest({}, "ful-window"));
    state.labels.get(bought.labelId)!.void_refusal = "The void window for this carrier has closed";
    await assert.rejects(port.voidLabel(bought.labelId), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
  });

  test("a carrier with no ShipEngine account configured is refused before anything is paid", async () => {
    const { port, state } = fresh();
    await assert.rejects(port.purchaseLabel(labelRequest({}, "ful-dhl", { carrierCode: "dhl_express" })), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
    assert.equal(state.purchases, 0);
  });
});

describe("ShipEngine failures", () => {
  const port = (apiKey: string) => new ShipEngineRatesLabels({ apiKey, baseUrl, carriers: CARRIERS });
  const rateCode = (code: string) => (e: unknown) => e instanceof ShippingRatePortError && e.code === code;
  const labelCode = (code: string) => (e: unknown) => e instanceof LabelPortError && e.code === code;

  test("401 is unavailable, and the key never appears in the error even when ShipEngine echoes it", async () => {
    const secret = "se_live_TOTALLY_SECRET_key";
    for (const attempt of [() => port(secret).quoteRates(rateRequest()), () => port(secret).purchaseLabel(labelRequest({}, "ful-401")), () => port(secret).getLabel("se-lbl-1")]) {
      const error = await (attempt() as Promise<unknown>).then(() => null, (e: unknown) => e as Error);
      assert.ok(error && ((error instanceof ShippingRatePortError) || (error instanceof LabelPortError)));
      assert.equal((error as ShippingRatePortError).code, "unavailable");
      for (const text of [error.message, String(error), JSON.stringify(error), error.stack ?? ""]) assert.ok(!text.includes(secret), text);
      assert.match(error.message, /401/);
    }
  });

  test("429 is rate_limited and 500 is unavailable", async () => {
    await assert.rejects(port("se_status_429").quoteRates(rateRequest()), rateCode("rate_limited"));
    await assert.rejects(port("se_status_429").purchaseLabel(labelRequest({}, "ful-429")), labelCode("rate_limited"));
    await assert.rejects(port("se_status_500").quoteRates(rateRequest()), rateCode("unavailable"));
    await assert.rejects(port("se_status_500").voidLabel("se-lbl-1"), labelCode("unavailable"));
  });

  test("a provider that cannot be reached is unavailable", async () => {
    const closed = new ShipEngineRatesLabels({ apiKey: "k", baseUrl: CLOSED, carriers: CARRIERS });
    await assert.rejects(closed.quoteRates(rateRequest()), rateCode("unavailable"));
    await assert.rejects(closed.getLabel("x"), labelCode("unavailable"));
  });

  test("oversized responses above 2 MiB are rejected cleanly via Content-Length and chunked streaming", async () => {
    const declaredPort = new ShipEngineRatesLabels({
      apiKey: "se_oversized_declared",
      baseUrl: "https://api.shipengine.com",
      carriers: CARRIERS,
      fetch: async () => new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024 + 1024) },
      }),
    });
    await assert.rejects(declaredPort.quoteRates(rateRequest()), rateCode("unavailable"));

    const chunk = new Uint8Array(256 * 1024);
    const streamedPort = new ShipEngineRatesLabels({
      apiKey: "se_oversized_stream",
      baseUrl: "https://api.shipengine.com",
      carriers: CARRIERS,
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < 10; i++) controller.enqueue(chunk);
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    await assert.rejects(streamedPort.getLabel("se-lbl-big"), labelCode("unavailable"));
  });
});
