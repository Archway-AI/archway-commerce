// Local node:http mocks of ShipEngine's and EasyPost's label APIs, for the tests of src/fulfillment/labels.ts and the return portal. Not imported by
// production code. Each API key is its own account (its own rates, labels and counters); a key no test made is refused with 401. The wire format
// follows the adapters' own contract tests (src/fulfillment/adapters/*-rates-labels.test.ts). Label files are https URLs, as real providers give.
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

type Json = Record<string, any>;
export type LabelProvider = "shipengine" | "easypost";
export type MockRate = { carrierCode: string; serviceCode: string; amount: string; currency: string; days?: number };
export type Account = {
  rates: MockRate[];
  /** Labels bought (each one a charge), and voids or refunds asked. */
  purchases: number; voids: number;
  /**
   * The next purchase call: `down` answers 503 and buys nothing; `refused` answers a 4xx and buys nothing; `paid_then_500` buys the label, then
   * answers 500 with an error that quotes the API key (a provider that took the money and failed to say so).
   */
  nextPurchase?: "down" | "refused" | "paid_then_500";
  /** The next label bought is answered with no cost (the adapter cannot read it); read back later, it has one. */
  unreadableNext?: boolean;
  /** The label file URL the provider gives. */
  labelUrl: "https" | "none" | "javascript" | "data";
  /** Each purchase call waits this long before it is answered (a slow provider, so two callers overlap). */
  purchaseDelayMs?: number;
  /** The carrier has scanned every parcel of this account: a void is refused. */
  shipped: boolean;
  requests: { method: string; path: string; body: Json }[];
  labels: Map<string, Json>; shipments: Map<string, Json>; rateIndex: Map<string, { shipmentId: string; rate: MockRate }>; seq: number;
};

const DEFAULT_RATES: MockRate[] = [
  { carrierCode: "usps", serviceCode: "usps_priority_mail", amount: "9.45", currency: "CAD", days: 2 },
  { carrierCode: "usps", serviceCode: "usps_ground_advantage", amount: "6.10", currency: "CAD", days: 5 },
];
const EASYPOST_RATES: MockRate[] = [
  { carrierCode: "USPS", serviceCode: "Priority", amount: "9.45", currency: "CAD", days: 2 },
  { carrierCode: "USPS", serviceCode: "GroundAdvantage", amount: "6.10", currency: "CAD", days: 5 },
];

const slow = (a: Account) => (a.purchaseDelayMs ? new Promise((resolve) => setTimeout(resolve, a.purchaseDelayMs)) : undefined);
const reply = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const read = async (req: IncomingMessage): Promise<Json> => {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
};
const fileUrl = (a: Account, id: string, ext: string): string | null =>
  a.labelUrl === "https" ? `https://labels.example/${id}.${ext}` : a.labelUrl === "javascript" ? "javascript:alert(document.cookie)" : a.labelUrl === "data" ? "data:application/pdf;base64,JVBERi0=" : null;

export type LabelProviders = {
  baseUrls: Record<LabelProvider, string>;
  /** A new account at the provider: its API key. */
  account: (provider: LabelProvider, rates?: MockRate[]) => { key: string; state: Account };
  close: () => Promise<void>;
};

/** Starts both mocks on loopback ports and holds globalThis.fetch to them: nothing a test does leaves the machine. */
export async function startLabelProviders(): Promise<LabelProviders> {
  const accounts = new Map<string, Account>();
  let keys = 0;
  const purchaseRefusal = (a: Account, res: ServerResponse, kind: LabelProvider): boolean => {
    const next = a.nextPurchase;
    if (next === "down" || next === "refused") {
      a.nextPurchase = undefined;
      if (next === "down") reply(res, 503, kind === "shipengine" ? { errors: [{ message: "Service unavailable" }] } : { error: { code: "SERVICE_UNAVAILABLE", message: "Service unavailable" } });
      else reply(res, kind === "shipengine" ? 400 : 422, kind === "shipengine"
        ? { errors: [{ error_code: "invalid_address", message: "the carrier refused the destination address" }] }
        : { error: { code: "SHIPMENT.INVALID_PARAMS", message: "the carrier refused the destination address" } });
      return true;
    }
    return false;
  };
  /** After a label is bought: the answer, unless the account is to fail after taking the money. */
  const paid = (a: Account, res: ServerResponse, key: string, body: Json) => {
    if (a.nextPurchase === "paid_then_500") {
      a.nextPurchase = undefined;
      return reply(res, 500, { errors: [{ message: `internal error while charging account ${key}` }], error: { code: "INTERNAL_SERVER_ERROR", message: `internal error while charging account ${key}` } });
    }
    reply(res, 200, body);
  };

  // ---- ShipEngine ------------------------------------------------------------------------------------------------------------------------
  const shipengine = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const body = await read(req);
    const key = String(req.headers["api-key"] ?? "");
    const a = accounts.get(key);
    if (!a) return reply(res, 401, { errors: [{ error_code: "unauthorized", message: `The API key '${key}' is invalid` }] });
    a.requests.push({ method: req.method ?? "", path: url.pathname + url.search, body });
    const route = `${req.method} ${url.pathname}`;
    const byExternal = (ref: string) => [...a.shipments.values()].find((s) => s.external_shipment_id === ref);
    const view = (l: Json) => ({ ...l, tracking_status: a.shipped && !l.voided ? "in_transit" : "unknown" });
    const makeLabel = (shipmentId: string, rate: MockRate | undefined, opts: Json): Json => {
      a.purchases++;
      const labelId = `se-lbl-${++a.seq}`;
      const format = opts.label_format ?? "pdf";
      const label: Json = {
        label_id: labelId, status: "completed", shipment_id: shipmentId, external_shipment_id: a.shipments.get(shipmentId)?.external_shipment_id ?? null,
        external_label_id: opts.external_label_id ?? null, tracking_number: `9400111899223197${String(a.seq).padStart(6, "0")}`, carrier_code: "stamps_com",
        service_code: rate?.serviceCode ?? "usps_priority_mail", is_return_label: opts.is_return_label === true, voided: false, label_format: format,
        label_download: { href: fileUrl(a, labelId, format), pdf: fileUrl(a, labelId, "pdf"), png: fileUrl(a, labelId, "png"), zpl: fileUrl(a, labelId, "zpl") },
        shipment_cost: { currency: (rate?.currency ?? "CAD").toLowerCase(), amount: Number(rate?.amount ?? "9.45") },
      };
      a.labels.set(labelId, label);
      return label;
    };
    const answer = (label: Json) => {
      if (!a.unreadableNext) return view(label);
      a.unreadableNext = false;
      return { ...view(label), shipment_cost: null };
    };
    let m: RegExpExecArray | null;
    if (route === "POST /v1/rates") {
      if (!body.rate_options?.carrier_ids?.length || body.shipment?.packages?.[0]?.weight?.unit !== "gram") return reply(res, 400, { errors: [{ message: "bad rate request" }] });
      const shipmentId = `se-shp-${++a.seq}`;
      a.shipments.set(shipmentId, { shipment_id: shipmentId, external_shipment_id: null, ship_to: body.shipment.ship_to, ship_from: body.shipment.ship_from, packages: body.shipment.packages });
      const rates = a.rates.map((r) => {
        const rateId = `se-rate-${++a.seq}`;
        a.rateIndex.set(rateId, { shipmentId, rate: r });
        return {
          rate_id: rateId, carrier_id: `se-${r.carrierCode}`, carrier_code: r.carrierCode, carrier_friendly_name: r.carrierCode.toUpperCase(), service_code: r.serviceCode,
          service_type: r.serviceCode.replace(/_/g, " "), shipping_amount: { currency: r.currency.toLowerCase(), amount: Number(r.amount) }, delivery_days: r.days ?? null,
          guaranteed_service: false, validation_status: "valid", error_messages: [],
        };
      });
      return reply(res, 200, { rate_response: { shipment_id: shipmentId, status: "completed", rates, invalid_rates: [], errors: [] } });
    }
    if ((m = /^GET \/v1\/labels\/external_shipment_id\/([^/]+)$/.exec(route))) {
      const shipment = byExternal(decodeURIComponent(m[1]));
      const label = shipment && [...a.labels.values()].reverse().find((l) => l.shipment_id === shipment.shipment_id);
      return label ? reply(res, 200, view(label)) : reply(res, 404, { errors: [{ message: "not found" }] });
    }
    if ((m = /^GET \/v1\/rates\/([^/]+)$/.exec(route))) {
      const found = a.rateIndex.get(decodeURIComponent(m[1]));
      return found ? reply(res, 200, { rate_id: m[1], shipment_id: found.shipmentId }) : reply(res, 404, { errors: [{ message: "not found" }] });
    }
    if ((m = /^(GET|PUT) \/v1\/shipments\/([^/]+)$/.exec(route))) {
      const shipment = a.shipments.get(decodeURIComponent(m[2]));
      if (!shipment) return reply(res, 404, { errors: [{ message: "not found" }] });
      if (m[1] === "GET") return reply(res, 200, shipment);
      if ([...a.labels.values()].some((l) => l.shipment_id === shipment.shipment_id)) return reply(res, 409, { errors: [{ error_code: "invalid_status", message: "the shipment has a label" }] });
      shipment.external_shipment_id = body.external_shipment_id ?? null;
      return reply(res, 200, shipment);
    }
    if ((m = /^POST \/v1\/labels\/rates\/([^/]+)$/.exec(route))) {
      await slow(a);
      const found = a.rateIndex.get(decodeURIComponent(m[1]));
      if (!found) return reply(res, 404, { errors: [{ message: "rate not found" }] });
      if ([...a.labels.values()].some((l) => l.shipment_id === found.shipmentId)) return reply(res, 400, { errors: [{ error_code: "invalid_status", message: "This rate has already been purchased" }] });
      if (purchaseRefusal(a, res, "shipengine")) return;
      return paid(a, res, key, answer(makeLabel(found.shipmentId, found.rate, body)));
    }
    if (route === "POST /v1/labels") {
      await slow(a);
      const external = body.shipment?.external_shipment_id ?? null;
      if (external && byExternal(external)) return reply(res, 409, { errors: [{ error_code: "duplicate_external_shipment_id", message: "external_shipment_id already exists" }] });
      if (purchaseRefusal(a, res, "shipengine")) return;
      const shipmentId = `se-shp-${++a.seq}`;
      a.shipments.set(shipmentId, { shipment_id: shipmentId, external_shipment_id: external });
      return paid(a, res, key, answer(makeLabel(shipmentId, a.rates.find((r) => r.serviceCode === body.shipment?.service_code), body)));
    }
    if (route === "GET /v1/labels") {
      const shipmentId = url.searchParams.get("shipment_id");
      return reply(res, 200, { labels: [...a.labels.values()].filter((l) => l.shipment_id === shipmentId).reverse().map(view) });
    }
    if ((m = /^GET \/v1\/labels\/([^/]+)$/.exec(route))) {
      const label = a.labels.get(decodeURIComponent(m[1]));
      return label ? reply(res, 200, view(label)) : reply(res, 404, { errors: [{ message: "not found" }] });
    }
    if ((m = /^PUT \/v1\/labels\/([^/]+)\/void$/.exec(route))) {
      const label = a.labels.get(decodeURIComponent(m[1]));
      if (!label) return reply(res, 404, { errors: [{ message: "not found" }] });
      a.voids++;
      if (a.shipped) return reply(res, 200, { approved: false, message: "The label has been scanned by the carrier and cannot be voided" });
      label.voided = true;
      label.status = "voided";
      return reply(res, 200, { approved: true, message: "Request for refund submitted." });
    }
    reply(res, 404, { errors: [{ message: `no route ${route}` }] });
  });

  // ---- EasyPost --------------------------------------------------------------------------------------------------------------------------
  const easypost = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://mock");
    const body = await read(req);
    const auth = String(req.headers.authorization ?? "");
    const key = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString("utf8").replace(/:$/, "") : "";
    const a = accounts.get(key);
    if (!a) return reply(res, 401, { error: { code: "APIKEY.INACTIVE", message: "API key is not active" } });
    a.requests.push({ method: req.method ?? "", path: url.pathname + url.search, body });
    const route = `${req.method} ${url.pathname}`;
    const notFound = () => reply(res, 404, { error: { code: "NOT_FOUND", message: "The requested resource could not be found." } });
    const view = (s: Json) => (s.postage_label && !s.refund_status && a.shipped ? { ...s, status: "in_transit" } : s);
    let m: RegExpExecArray | null;
    if (route === "POST /v2/shipments") {
      const s = body.shipment ?? {};
      if (!s.to_address || !s.from_address || !(s.parcel?.weight > 0)) return reply(res, 422, { error: { code: "SHIPMENT.INVALID_PARAMS", message: "bad shipment" } });
      const id = `shp_${++a.seq}`;
      const shipment: Json = {
        id, object: "Shipment", reference: s.reference ?? null, is_return: s.is_return === true, options: s.options ?? {}, parcel: s.parcel,
        status: "unknown", tracking_code: null, postage_label: null, selected_rate: null, tracker: null, refund_status: null,
        rates: a.rates.map((r) => ({ id: `rate_${++a.seq}`, object: "Rate", shipment_id: id, carrier: r.carrierCode, service: r.serviceCode, rate: r.amount, currency: r.currency, delivery_days: r.days ?? null })),
      };
      a.shipments.set(id, shipment);
      return reply(res, 201, shipment);
    }
    if ((m = /^POST \/v2\/shipments\/([^/]+)\/buy$/.exec(route))) {
      await slow(a);
      const s = a.shipments.get(decodeURIComponent(m[1]));
      if (!s) return notFound();
      if (s.postage_label) return reply(res, 422, { error: { code: "SHIPMENT.POSTAGE.EXISTS", message: "Postage has already been purchased for the Shipment." } });
      const rate = s.rates.find((r: Json) => r.id === body.rate?.id);
      if (!rate) return reply(res, 422, { error: { code: "SHIPMENT.MISSING_RATE", message: "A valid Rate is required." } });
      if (purchaseRefusal(a, res, "easypost")) return;
      a.purchases++;
      const format = String(s.options?.label_format ?? "PNG").toUpperCase();
      s.selected_rate = rate;
      s.tracking_code = `9400111899223197${String(++a.seq).padStart(6, "0")}`;
      s.status = "pre_transit";
      s.postage_label = {
        id: `pl_${a.seq}`, object: "PostageLabel", label_url: fileUrl(a, s.id, "png"),
        label_pdf_url: format === "PDF" ? fileUrl(a, s.id, "pdf") : null, label_zpl_url: format === "ZPL" ? fileUrl(a, s.id, "zpl") : null,
      };
      s.tracker = { id: `trk_${a.seq}`, public_url: `https://track.easypost.com/${s.id}` };
      if (a.unreadableNext) {
        a.unreadableNext = false;
        return paid(a, res, key, { ...s, selected_rate: { ...rate, rate: null } });
      }
      return paid(a, res, key, s);
    }
    if ((m = /^GET \/v2\/shipments\/([^/]+)\/label$/.exec(route))) {
      const s = a.shipments.get(decodeURIComponent(m[1]));
      if (!s?.postage_label) return notFound();
      const format = url.searchParams.get("file_format");
      if (format === "ZPL") s.postage_label.label_zpl_url = fileUrl(a, s.id, "zpl");
      else if (format === "PDF") s.postage_label.label_pdf_url = fileUrl(a, s.id, "pdf");
      return reply(res, 200, view(s));
    }
    if ((m = /^POST \/v2\/shipments\/([^/]+)\/refund$/.exec(route))) {
      const s = a.shipments.get(decodeURIComponent(m[1]));
      if (!s?.postage_label) return notFound();
      a.voids++;
      s.refund_status = a.shipped ? "rejected" : "submitted";
      return reply(res, 200, view(s));
    }
    if (route === "GET /v2/shipments") {
      const all = [...a.shipments.values()].reverse().filter((x) => url.searchParams.get("purchased") !== "true" || x.postage_label);
      return reply(res, 200, { shipments: all.slice(0, Number(url.searchParams.get("page_size") ?? 20)).map(view), has_more: false });
    }
    if ((m = /^GET \/v2\/shipments\/([^/]+)$/.exec(route))) {
      const s = a.shipments.get(decodeURIComponent(m[1]));
      return s ? reply(res, 200, view(s)) : notFound();
    }
    notFound();
  });

  const listen = async (server: Server) => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const baseUrls = { shipengine: await listen(shipengine), easypost: await listen(easypost) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const target = String(input instanceof Request ? input.url : input);
    if (!Object.values(baseUrls).some((b) => target.startsWith(`${b}/`))) throw new Error(`a test tried to reach ${target}`);
    return realFetch(input, init);
  }) as typeof fetch;

  return {
    baseUrls,
    account(provider, rates) {
      const key = `${provider === "shipengine" ? "se" : "ep"}_test_key_${process.pid}_${++keys}_secretvalue`;
      const state: Account = {
        rates: rates ?? (provider === "shipengine" ? DEFAULT_RATES : EASYPOST_RATES), purchases: 0, voids: 0, labelUrl: "https", shipped: false, requests: [],
        labels: new Map(), shipments: new Map(), rateIndex: new Map(), seq: 0,
      };
      accounts.set(key, state);
      return { key, state };
    },
    async close() {
      globalThis.fetch = realFetch;
      for (const server of [shipengine, easypost]) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}
