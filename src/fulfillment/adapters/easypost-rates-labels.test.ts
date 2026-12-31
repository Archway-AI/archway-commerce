// EasyPost adapter against a local node:http mock of the EasyPost API. Every request is held to the mock's origin: nothing leaves the machine.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, test } from "node:test";
import { labelContract, labelRequest } from "../label-contract.ts";
import { LabelPortError } from "../label-port.ts";
import { rateContract, rateRequest } from "../rate-contract.ts";
import type { ScriptedRate } from "../rate-contract.ts";
import { quoteRatesWithFallback, ShippingRatePortError } from "../rate-port.ts";
import type { RateQuote } from "../rate-port.ts";
import { carrierCode, EasyPostRatesLabels } from "./easypost-rates-labels.ts";

type Json = Record<string, any>;
type State = {
  rates: ScriptedRate[]; calls: number; stalled: boolean; purchases: number; conversions: string[]; seq: number; failConversions?: boolean; listBlind?: boolean; staleReads?: number;
  shipments: Map<string, Json>; byReference: Map<string, string>;
  requests: { method: string; path: string; headers: IncomingMessage["headers"]; body: Json }[];
};
const states = new Map<string, State>();
const hanging: ServerResponse[] = [];
let keySeq = 0;
/** EasyPost's names for the contract's carriers. */
const CARRIER_NAMES: Record<string, string> = { usps: "USPS", ups: "UPS", fedex: "FedEx", canada_post: "CanadaPost" };

const reply = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const read = async (req: IncomingMessage): Promise<Json> => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
};
const notFound = (res: ServerResponse) => reply(res, 404, { error: { code: "NOT_FOUND", message: "The requested resource could not be found." } });

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://mock");
  const body = await read(req);
  const auth = String(req.headers.authorization ?? "");
  const key = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString("utf8").replace(/:$/, "") : "";
  if (key === "ep_status_429") return reply(res, 429, { error: { code: "RATE_LIMITED", message: "Too many requests" } });
  if (key === "ep_status_500") return reply(res, 500, { error: { code: "INTERNAL_SERVER_ERROR", message: "Something went wrong" } });
  const state = states.get(key);
  if (!state) return reply(res, 401, { error: { code: "APIKEY.INACTIVE", message: `API key ${key} (${auth}) is not active` } });
  state.requests.push({ method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, body });
  const origin = `http://${req.headers.host}`;
  const route = `${req.method} ${url.pathname}`;
  let m: RegExpExecArray | null;

  if (route === "POST /v2/shipments") {
    state.calls++;
    if (state.stalled) return void hanging.push(res);
    const s = body.shipment ?? {};
    if (!s.to_address || !s.from_address || !(s.parcel?.weight > 0)) return reply(res, 422, { error: { code: "SHIPMENT.INVALID_PARAMS", message: "bad shipment" } });
    if (s.carrier_accounts?.includes("ca_deactivated")) return reply(res, 422, { error: { code: "SHIPMENT.INVALID_PARAMS", message: "carrier account ca_deactivated is not active" } });
    const id = `shp_${++state.seq}`;
    const shipment: Json = {
      id, object: "Shipment", mode: "test", reference: s.reference ?? null, is_return: s.is_return === true, options: s.options ?? {}, parcel: s.parcel, customs_info: s.customs_info ?? null,
      status: "unknown", tracking_code: null, postage_label: null, selected_rate: null, tracker: null, refund_status: null, messages: [],
      rates: state.rates.map((r) => ({
        id: `rate_${++state.seq}`, object: "Rate", shipment_id: id, carrier: CARRIER_NAMES[r.carrierCode] ?? r.carrierCode, service: r.serviceCode, rate: r.amount, currency: r.currency,
        delivery_days: r.estimatedDays ?? null, delivery_date: r.estimatedDays ? "2026-12-22T00:00:00Z" : null, delivery_date_guaranteed: false,
      })),
    };
    state.shipments.set(id, shipment);
    if (shipment.reference) state.byReference.set(shipment.reference, id);
    return reply(res, 201, shipment);
  }
  const shipmentOf = (idOrRef: string) => state.shipments.get(decodeURIComponent(idOrRef)) ?? state.shipments.get(state.byReference.get(decodeURIComponent(idOrRef)) ?? "");
  const file = (s: Json, ext: string) => (s.reference === "evil-js" ? "javascript:alert(1)" : s.reference === "evil-http" ? `http://evil.example/${s.id}.${ext}` : `${origin}/files/${s.id}.${ext}`);

  if ((m = /^POST \/v2\/shipments\/([^/]+)\/buy$/.exec(route))) {
    const s = state.shipments.get(decodeURIComponent(m[1]));
    if (!s) return notFound(res);
    if (s.postage_label) return reply(res, 422, { error: { code: "SHIPMENT.POSTAGE.EXISTS", message: "Postage has already been purchased for the Shipment." } });
    const rate = s.rates.find((r: Json) => r.id === body.rate?.id);
    if (!rate) return reply(res, 422, { error: { code: "SHIPMENT.MISSING_RATE", message: "A valid Rate is required." } });
    state.purchases++;
    const format = String(s.options?.label_format ?? "PNG").toUpperCase();
    s.selected_rate = s.reference === "no-cost" ? { ...rate, rate: null } : rate;
    s.tracking_code = `94001118992231974${String(state.seq).padStart(5, "0")}`;
    s.status = "pre_transit";
    s.postage_label = {
      id: `pl_${++state.seq}`, object: "PostageLabel", label_file_type: "image/png", label_url: file(s, "png"),
      label_pdf_url: format === "PDF" ? file(s, "pdf") : null, label_zpl_url: format === "ZPL" ? file(s, "zpl") : null,
    };
    s.tracker = { id: `trk_${state.seq}`, public_url: `https://track.easypost.com/${s.id}` };
    return reply(res, 200, s);
  }
  if ((m = /^GET \/v2\/shipments\/([^/]+)\/label$/.exec(route))) {
    const s = state.shipments.get(decodeURIComponent(m[1]));
    if (!s) return notFound(res);
    if (!s.postage_label) return reply(res, 422, { error: { code: "SHIPMENT.POSTAGE.REQUIRED", message: "Purchased postage is required." } });
    const format = url.searchParams.get("file_format");
    state.conversions.push(String(format));
    if (state.failConversions) return reply(res, 500, { error: { code: "INTERNAL_SERVER_ERROR", message: "label conversion failed" } });
    if (format === "ZPL") s.postage_label.label_zpl_url = file(s, "zpl");
    else if (format === "PDF") s.postage_label.label_pdf_url = file(s, "pdf");
    else return reply(res, 422, { error: { code: "SHIPMENT.POSTAGE.INVALID_FORMAT", message: "bad format" } });
    return reply(res, 200, s);
  }
  if ((m = /^POST \/v2\/shipments\/([^/]+)\/refund$/.exec(route))) {
    const s = state.shipments.get(decodeURIComponent(m[1]));
    if (!s) return notFound(res);
    if (!s.postage_label) return reply(res, 422, { error: { code: "SHIPMENT.POSTAGE.REQUIRED", message: "Purchased postage is required." } });
    if (s.refund_status) return reply(res, 422, { error: { code: "SHIPMENT.REFUND.UNAVAILABLE", message: "already refunded" } });
    s.refund_status = s.status === "unknown" || s.status === "pre_transit" ? "submitted" : "rejected";
    return reply(res, 200, s);
  }
  if (route === "GET /v2/shipments") {
    // EasyPost lists newest first and cannot filter by reference; `purchased`, `page_size` and `before_id` are its own parameters.
    const purchased = url.searchParams.get("purchased") === "true";
    const size = Number(url.searchParams.get("page_size") ?? 20);
    const beforeId = url.searchParams.get("before_id");
    let all = state.listBlind ? [] : [...state.shipments.values()].reverse().filter((x) => !purchased || x.postage_label);
    if (beforeId) {
      const idx = all.findIndex((x) => x.id === beforeId);
      all = idx >= 0 ? all.slice(idx + 1) : [];
    }
    return reply(res, 200, { shipments: all.slice(0, size), has_more: all.length > size });
  }
  if ((m = /^GET \/v2\/shipments\/([^/]+)$/.exec(route))) {
    const s = shipmentOf(m[1]);
    if (s && state.staleReads) {
      state.staleReads--;
      return reply(res, 200, { ...s, postage_label: null, selected_rate: null, tracking_code: null });
    }
    return s ? reply(res, 200, s) : notFound(res);
  }
  notFound(res);
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// No request leaves for anywhere but the mock.
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const target = String(input instanceof Request ? input.url : input);
  if (!target.startsWith(`${baseUrl}/`)) throw new Error(`a test tried to reach ${target}`);
  return realFetch(input, init);
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
  for (const res of hanging) res.destroy();
  server.closeAllConnections();
  server.close();
});

const DEFAULT_RATES: ScriptedRate[] = [
  { carrierCode: "usps", serviceCode: "Priority", amount: "7.58", currency: "USD", estimatedDays: 2 },
  { carrierCode: "usps", serviceCode: "GroundAdvantage", amount: "5.25", currency: "USD", estimatedDays: 5 },
  { carrierCode: "ups", serviceCode: "Ground", amount: "12.50", currency: "USD", estimatedDays: 5 },
];
function fresh(rates: ScriptedRate[] = DEFAULT_RATES, extra: Partial<ConstructorParameters<typeof EasyPostRatesLabels>[0]> = {}) {
  const key = `ep_test_${++keySeq}_secret`;
  const state: State = { rates, calls: 0, stalled: false, purchases: 0, conversions: [], seq: 0, shipments: new Map(), byReference: new Map(), requests: [] };
  states.set(key, state);
  return { key, state, port: new EasyPostRatesLabels({ apiKey: key, baseUrl, ...extra }) };
}
const SERVICE = { carrierCode: "usps", serviceCode: "Priority" };

rateContract("easypost", (rates) => {
  const { port, state } = fresh(rates);
  return { port, calls: () => state.calls, stall: () => { state.stalled = true; } };
});

labelContract("easypost", () => {
  const { port, state } = fresh();
  return {
    port, rates: port, purchases: () => state.purchases, service: SERVICE,
    ship: (labelId) => { state.shipments.get(labelId)!.status = "in_transit"; },
  };
});

describe("quoteRatesWithFallback over EasyPost", () => {
  const FLAT: RateQuote[] = [{ provider: "flat", rateId: "flat", carrierCode: "flat", carrierName: "Flat", serviceCode: "standard", serviceName: "Standard", amountMinor: 999, currency: "USD", estimatedDays: null, deliveryDate: null, guaranteed: false }];
  test("live rates when EasyPost answers, the fallback when it stalls, is down or rate limited", async () => {
    const { port, state } = fresh();
    const live = await quoteRatesWithFallback(port, rateRequest(), FLAT);
    assert.equal(live.fellBack, false);
    assert.deepEqual(live.quotes.map((q) => q.amountMinor), [525, 758, 1250]);
    state.stalled = true;
    assert.deepEqual(await quoteRatesWithFallback(port, rateRequest(), FLAT, 80), { quotes: FLAT, fellBack: true, reason: "timeout" });
    const down = new EasyPostRatesLabels({ apiKey: "ep_status_500", baseUrl });
    assert.deepEqual(await quoteRatesWithFallback(down, rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "unavailable" });
    const limited = new EasyPostRatesLabels({ apiKey: "ep_status_429", baseUrl });
    assert.deepEqual(await quoteRatesWithFallback(limited, rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "rate_limited" });
  });
  test("a carrier account EasyPost refuses is provider_rejected, and checkout gets the fallback", async () => {
    const { port } = fresh(DEFAULT_RATES, { carrierAccounts: ["ca_deactivated"] });
    await assert.rejects(port.quoteRates(rateRequest()), (e: unknown) => e instanceof ShippingRatePortError && e.code === "provider_rejected");
    assert.deepEqual(await quoteRatesWithFallback(port, rateRequest(), FLAT), { quotes: FLAT, fellBack: true, reason: "provider_rejected" });
  });
});

describe("the EasyPost wire", () => {
  test("carrier names become carrier codes", () => {
    assert.equal(carrierCode("USPS"), "usps");
    assert.equal(carrierCode("FedEx"), "fedex");
    assert.equal(carrierCode("Canada Post"), "canada_post");
  });

  test("a quote is a shipment in ounces and inches under Basic auth, and each rate carries its shipment id", async () => {
    const { port, state, key } = fresh();
    const quotes = await port.quoteRates(rateRequest());
    const sent = state.requests[0];
    assert.equal(sent.headers.authorization, `Basic ${Buffer.from(`${key}:`).toString("base64")}`);
    assert.deepEqual(sent.body.shipment.parcel, { weight: 26.4555, length: 11.8111, width: 7.8741, height: 3.9371 });
    assert.equal(sent.body.shipment.from_address.country, "CA");
    assert.equal(sent.body.shipment.to_address.street1, "1 Main St");
    assert.equal(sent.body.shipment.customs_info, undefined);
    assert.ok(quotes.every((q) => q.shipmentId === "shp_1"));
    assert.deepEqual(quotes.map((q) => [q.carrierCode, q.carrierName, q.serviceCode, q.serviceName]), [
      ["usps", "USPS", "GroundAdvantage", "Ground Advantage"], ["usps", "USPS", "Priority", "Priority"], ["ups", "UPS", "Ground", "Ground"],
    ]);
  });

  test("customs info carries each line's total value and weight, signed by the shipper", async () => {
    const { port, state } = fresh();
    await port.quoteRates(rateRequest({ customs: [{ description: "Cotton tee", quantity: 2, weightGrams: 200, valueMinor: 2500, currency: "USD", hsCode: "6109.10", countryOfOrigin: "CA" }] }));
    const info = state.requests[0].body.shipment.customs_info;
    assert.equal(info.customs_certify, true);
    assert.equal(info.customs_signer, "Archway Shop");
    assert.equal(info.contents_type, "merchandise");
    assert.equal("eel_pfc" in info, false, "non-US origin must not default a US NOEEI exemption");
    assert.deepEqual(info.customs_items, [{ description: "Cotton tee", quantity: 2, value: "50.00", currency: "USD", weight: 14.1096, hs_tariff_number: "6109.10", origin_country: "CA" }]);
  });

  test("customs eel_pfc defaults to NOEEI 30.37(a) only for US-origin USD shipments up to $2,500, or uses caller-supplied eelPfc", async () => {
    const { port, state } = fresh();
    const usOrigin = { ...rateRequest().origin, countryCode: "US", provinceCode: "NY", city: "New York", zip: "10001" };

    // US origin, USD total === $2,500.00 -> defaults NOEEI 30.37(a)
    await port.quoteRates(rateRequest({
      origin: usOrigin,
      customs: [{ description: "Jacket", quantity: 2, weightGrams: 500, valueMinor: 125_000, currency: "USD" }],
    }));
    assert.equal(state.requests.at(-1)!.body.shipment.customs_info.eel_pfc, "NOEEI 30.37(a)");

    // US origin, USD total === $2,500.01 -> omits eel_pfc (requires AES ITN)
    await port.quoteRates(rateRequest({
      origin: usOrigin,
      customs: [{ description: "Watch", quantity: 1, weightGrams: 200, valueMinor: 250_001, currency: "USD" }],
    }));
    assert.equal("eel_pfc" in state.requests.at(-1)!.body.shipment.customs_info, false);

    // US origin, non-USD currency -> omits eel_pfc
    await port.quoteRates(rateRequest({
      origin: usOrigin,
      customs: [{ description: "Tee", quantity: 1, weightGrams: 200, valueMinor: 2000, currency: "CAD" }],
    }));
    assert.equal("eel_pfc" in state.requests.at(-1)!.body.shipment.customs_info, false);

    // Explicit caller-supplied eelPfc overrides omission on high-value US shipment and direct label purchase
    await port.quoteRates({
      ...rateRequest({
        origin: usOrigin,
        customs: [{ description: "Watch", quantity: 1, weightGrams: 200, valueMinor: 300_000, currency: "USD" }],
      }),
      eelPfc: "AES X20260101123456",
    });
    assert.equal(state.requests.at(-1)!.body.shipment.customs_info.eel_pfc, "AES X20260101123456");

    await port.purchaseLabel({
      ...labelRequest({ service: SERVICE }, "ful-aes-direct", {
        origin: usOrigin,
        customs: [{ description: "Watch", quantity: 1, weightGrams: 200, valueMinor: 300_000, currency: "USD" }],
      }),
      eelPfc: "AES X20260101999999",
    });
    const shipmentReq = state.requests.find((r) => r.method === "POST" && r.path === "/v2/shipments" && r.body.shipment.reference === "ful-aes-direct");
    assert.equal(shipmentReq?.body.shipment.customs_info.eel_pfc, "AES X20260101999999");
  });

  test("EasyPost quotes one parcel per shipment; more is refused before it is asked", async () => {
    const { port, state } = fresh();
    await assert.rejects(port.quoteRates(rateRequest({ parcels: [{ weightGrams: 100 }, { weightGrams: 200 }] })), (e: unknown) => e instanceof ShippingRatePortError && e.code === "rejected");
    assert.equal(state.calls, 0);
  });

  test("a direct label looks the reference up, then makes a return shipment in the asked format and buys its rate under the Idempotency-Key", async () => {
    const { port, state } = fresh();
    const label = await port.purchaseLabel(labelRequest({ service: SERVICE }, "ret-wire", { isReturn: true, format: "zpl" }));
    assert.deepEqual(state.requests.map((r) => `${r.method} ${r.path}`), ["GET /v2/shipments?purchased=true&page_size=100", "POST /v2/shipments", `POST /v2/shipments/${label.labelId}/buy`]);
    const made = state.requests[1].body.shipment;
    assert.equal(made.reference, "ret-wire");
    assert.equal(made.is_return, true);
    assert.deepEqual(made.options, { label_format: "ZPL" });
    assert.equal(state.requests[2].headers["idempotency-key"], "ret-wire");
    assert.equal(label.isReturn, true);
    assert.equal(label.format, "zpl");
    assert.match(label.labelUrl!, /\.zpl$/);
    assert.equal(label.costMinor, 758);
    assert.deepEqual(state.conversions, []);
  });

  test("a quoted rate bought as ZPL is converted with GET /label?file_format=ZPL; a return is never bought from a rate", async () => {
    const { port, state } = fresh();
    const [quote] = await port.quoteRates(rateRequest());
    const label = await port.purchaseLabel({ reference: "ful-zpl", rateId: quote.rateId, shipmentId: quote.shipmentId, format: "zpl" });
    assert.deepEqual(state.conversions, ["ZPL"]);
    assert.equal(label.format, "zpl");
    assert.match(label.labelUrl!, /\.zpl$/);
    assert.equal(label.costMinor, 525);
    const reject = (e: unknown) => e instanceof LabelPortError && e.code === "rejected";
    await assert.rejects(port.purchaseLabel({ reference: "ret-rate", rateId: quote.rateId, shipmentId: quote.shipmentId, isReturn: true }), reject);
    await assert.rejects(port.purchaseLabel({ reference: "no-shp", rateId: quote.rateId }), reject);
    assert.equal(state.purchases, 1);
  });

  test("a quote made for a reference carries it on its shipment", async () => {
    const { port, state } = fresh();
    await port.quoteRates(rateRequest({ reference: "ful-quote" }));
    assert.equal(state.requests[0].body.shipment.reference, "ful-quote");
  });

  test("a shipment quoted for another reference is refused before anything is paid", async () => {
    const { port, state } = fresh();
    const [quote] = await port.quoteRates(rateRequest({ reference: "ful-owner" }));
    await assert.rejects(port.purchaseLabel({ reference: "ful-other", rateId: quote.rateId, shipmentId: quote.shipmentId }), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
    assert.equal(state.purchases, 0);
  });

  test("a shipment bought meanwhile (SHIPMENT.POSTAGE.EXISTS) is read back only as the reference's own label", async () => {
    const { port, state } = fresh();
    for (const [quoteReference, owner, retry, outcome] of [["ful-race", "ful-race", "ful-race", "same"], [undefined, "ful-first", "ful-second", "rejected"]] as const) {
      const [quote] = await port.quoteRates(rateRequest(quoteReference ? { reference: quoteReference } : {}));
      const bought = await port.purchaseLabel({ reference: owner, rateId: quote.rateId, shipmentId: quote.shipmentId });
      // The lookup misses and the adapter's read of the shipment is from before the buy: only EasyPost's answer to the buy can stop it.
      state.listBlind = true;
      state.staleReads = 1;
      const again = port.purchaseLabel({ reference: retry, rateId: quote.rateId, shipmentId: quote.shipmentId });
      if (outcome === "same") assert.equal((await again).labelId, bought.labelId);
      else await assert.rejects(again, (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
      assert.ok(state.requests.some((r) => r.path === `/v2/shipments/${quote.shipmentId}/buy` && r.headers["idempotency-key"] === retry), "the buy was attempted");
      state.listBlind = false;
    }
    assert.equal(state.purchases, 2);
  });

  test("a ZPL conversion that fails after the buy is purchased_unreadable with the label id, and a retry pays nothing more", async () => {
    const { port, state } = fresh();
    const [quote] = await port.quoteRates(rateRequest({ reference: "ful-zpl-broken" }));
    state.failConversions = true;
    const error = await port.purchaseLabel({ reference: "ful-zpl-broken", rateId: quote.rateId, shipmentId: quote.shipmentId, format: "zpl" }).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof LabelPortError && error.code === "purchased_unreadable", String(error));
    assert.equal(error.labelId, quote.shipmentId);
    assert.equal(state.purchases, 1);
    state.failConversions = false;
    const retried = await port.purchaseLabel({ reference: "ful-zpl-broken", rateId: quote.rateId, shipmentId: quote.shipmentId, format: "zpl" });
    assert.equal(retried.labelId, quote.shipmentId);
    assert.equal(retried.format, "zpl");
    assert.equal(state.purchases, 1);
  });

  test("a paid label whose cost cannot be read is purchased_unreadable with its shipment id, never a cost of 0", async () => {
    const { port, state } = fresh();
    const error = await port.purchaseLabel(labelRequest({ service: SERVICE }, "no-cost")).then(() => null, (e: unknown) => e);
    assert.ok(error instanceof LabelPortError && error.code === "purchased_unreadable", String(error));
    assert.match(error.labelId ?? "", /^shp_/);
    assert.equal(state.purchases, 1);
  });

  test("a label whose refund the carrier already rejected is already_shipped, and no second refund is asked", async () => {
    const { port, state } = fresh();
    const label = await port.purchaseLabel(labelRequest({ service: SERVICE }, "ful-refused"));
    state.shipments.get(label.labelId)!.refund_status = "rejected";
    await assert.rejects(port.voidLabel(label.labelId), (e: unknown) => e instanceof LabelPortError && e.code === "already_shipped");
    assert.ok(!state.requests.some((r) => r.path.endsWith("/refund")));
  });

  test("a base URL that is not https is refused, except plain http on a loopback host", () => {
    for (const bad of ["http://api.easypost.com", "http://192.168.1.10", "file:///etc/passwd"]) assert.throws(() => new EasyPostRatesLabels({ apiKey: "k", baseUrl: bad }), Error, bad);
    for (const ok of ["https://api.easypost.com", "http://127.0.0.1:9", "http://localhost:9"]) new EasyPostRatesLabels({ apiKey: "k", baseUrl: ok });
  });

  test("a direct label for a service EasyPost does not offer is refused, and nothing is paid", async () => {
    const { port, state } = fresh();
    await assert.rejects(port.purchaseLabel(labelRequest({}, "ful-none", { carrierCode: "usps", serviceCode: "Express" })), (e: unknown) => e instanceof LabelPortError && e.code === "rejected");
    assert.equal(state.purchases, 0);
  });

  test("a label URL that is not https (or the mock's own origin) is never passed on", async () => {
    const { port } = fresh();
    assert.equal((await port.purchaseLabel(labelRequest({ service: SERVICE }, "evil-js"))).labelUrl, null);
    assert.equal((await port.purchaseLabel(labelRequest({ service: SERVICE }, "evil-http"))).labelUrl, null);
  });

  test("retry dedup paginates via before_id across pages and stops at 5 pages", async () => {
    const { port, state } = fresh();
    const original = await port.purchaseLabel(labelRequest({ service: SERVICE }, "ful-page-2"));
    assert.equal(state.purchases, 1);

    // Seed 105 newer purchased shipments so original sits on page 2 (past the first 100).
    for (let i = 0; i < 105; i++) {
      const id = `shp_fill_${++state.seq}`;
      state.shipments.set(id, {
        id, object: "Shipment", mode: "test", reference: `other-${i}`, is_return: false,
        status: "pre_transit", tracking_code: `940000000000000000${i}`, refund_status: null,
        selected_rate: { id: `rate_fill_${i}`, carrier: "USPS", service: "Priority", rate: "7.58", currency: "USD" },
        postage_label: { id: `pl_fill_${i}`, label_url: `${baseUrl}/files/${id}.png`, label_pdf_url: `${baseUrl}/files/${id}.pdf` },
        tracker: { id: `trk_fill_${i}`, public_url: `https://track.easypost.com/${id}` },
      });
    }

    const beforeReqs = state.requests.length;
    const retried = await port.purchaseLabel(labelRequest({ service: SERVICE }, "ful-page-2"));
    assert.equal(retried.labelId, original.labelId);
    assert.equal(state.purchases, 1, "must deduplicate from page 2 without purchasing a second label");
    const listPaths = state.requests.slice(beforeReqs).filter((r) => r.method === "GET" && r.path.startsWith("/v2/shipments?")).map((r) => r.path);
    assert.equal(listPaths.length, 2);
    assert.equal(listPaths[0], "/v2/shipments?purchased=true&page_size=100");
    assert.match(listPaths[1], /^\/v2\/shipments\?purchased=true&page_size=100&before_id=shp_fill_/);

    // Seed 450 more shipments (>500 total) and confirm lookup caps at MAX_DEDUP_PAGES = 5 pages.
    for (let i = 0; i < 450; i++) {
      const id = `shp_deep_${++state.seq}`;
      state.shipments.set(id, {
        id, object: "Shipment", mode: "test", reference: `deep-${i}`, is_return: false,
        status: "pre_transit", tracking_code: `940000000000009999${i}`, refund_status: null,
        selected_rate: { id: `rate_deep_${i}`, carrier: "USPS", service: "Priority", rate: "7.58", currency: "USD" },
        postage_label: { id: `pl_deep_${i}`, label_url: `${baseUrl}/files/${id}.png`, label_pdf_url: `${baseUrl}/files/${id}.pdf` },
        tracker: { id: `trk_deep_${i}`, public_url: `https://track.easypost.com/${id}` },
      });
    }
    const beforeCapReqs = state.requests.length;
    await port.purchaseLabel(labelRequest({ service: SERVICE }, "ful-brand-new"));
    const capListPaths = state.requests.slice(beforeCapReqs).filter((r) => r.method === "GET" && r.path.startsWith("/v2/shipments?")).map((r) => r.path);
    assert.equal(capListPaths.length, 5);
    assert.equal(state.purchases, 2);
  });

  test("a voided label reads as voided, and a shipment that was never bought is no label", async () => {
    const { port, state } = fresh();
    const label = await port.purchaseLabel(labelRequest({ service: SERVICE }, "ful-void"));
    await port.voidLabel(label.labelId);
    assert.equal(state.shipments.get(label.labelId)!.refund_status, "submitted");
    const [quote] = await port.quoteRates(rateRequest());
    assert.equal(await port.getLabel(quote.shipmentId!), null);
    await assert.rejects(port.voidLabel(quote.shipmentId!), (e: unknown) => e instanceof LabelPortError && e.code === "not_found");
  });
});

describe("EasyPost failures", () => {
  const port = (apiKey: string) => new EasyPostRatesLabels({ apiKey, baseUrl });
  test("401 is unavailable, and neither the key nor its Basic header appears in the error even when EasyPost echoes them", async () => {
    const secret = "EZAK_live_TOTALLY_SECRET";
    const basic = Buffer.from(`${secret}:`).toString("base64");
    for (const attempt of [() => port(secret).quoteRates(rateRequest()), () => port(secret).purchaseLabel(labelRequest({ service: SERVICE }, "ful-401")), () => port(secret).voidLabel("shp_1")]) {
      const error = await (attempt() as Promise<unknown>).then(() => null, (e: unknown) => e as Error);
      assert.ok(error instanceof ShippingRatePortError || error instanceof LabelPortError);
      assert.equal(error.code, "unavailable");
      for (const text of [error.message, String(error), JSON.stringify(error), error.stack ?? ""]) {
        assert.ok(!text.includes(secret) && !text.includes(basic), text);
      }
      assert.match(error.message, /401/);
    }
  });

  test("429 is rate_limited and 500 is unavailable", async () => {
    const rate = (code: string) => (e: unknown) => e instanceof ShippingRatePortError && e.code === code;
    const label = (code: string) => (e: unknown) => e instanceof LabelPortError && e.code === code;
    await assert.rejects(port("ep_status_429").quoteRates(rateRequest()), rate("rate_limited"));
    await assert.rejects(port("ep_status_429").purchaseLabel(labelRequest({ service: SERVICE }, "ful-429")), label("rate_limited"));
    await assert.rejects(port("ep_status_500").quoteRates(rateRequest()), rate("unavailable"));
    await assert.rejects(port("ep_status_500").getLabel("shp_1"), label("unavailable"));
  });

  test("oversized responses above 2 MiB are rejected cleanly via Content-Length and chunked streaming", async () => {
    const oversizeBytes = 2 * 1024 * 1024 + 1024;
    const declaredPort = new EasyPostRatesLabels({
      apiKey: "ep_oversized_declared",
      baseUrl: "https://api.easypost.com",
      fetch: async () => new Response("{}", {
        status: 200,
        headers: { "content-type": "application/json", "content-length": String(oversizeBytes) },
      }),
    });
    await assert.rejects(
      declaredPort.quoteRates(rateRequest()),
      (e: unknown) => e instanceof ShippingRatePortError && e.code === "unavailable",
    );

    const chunk = new Uint8Array(256 * 1024);
    const streamedPort = new EasyPostRatesLabels({
      apiKey: "ep_oversized_stream",
      baseUrl: "https://api.easypost.com",
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          for (let i = 0; i < 10; i++) controller.enqueue(chunk);
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "application/json" } }),
    });
    await assert.rejects(
      streamedPort.getLabel("shp_big"),
      (e: unknown) => e instanceof LabelPortError && e.code === "unavailable",
    );
  });
});
