// ShipEngine as a ShippingRatePort and a LabelPort (https://shipengine.github.io/shipengine-openapi/). Auth is the `API-Key` header.
//
//   quoteRates     POST /v1/rates. Grams go as grams, millimetres as centimetres. A rate's price is its shipping, insurance, confirmation and
//                  other amounts together. Rates with errors are left out.
//   purchaseLabel  from a rate: POST /v1/labels/rates/{rate_id}; direct: POST /v1/labels with shipment.external_shipment_id = reference. Both send
//                  `Idempotency-Key: reference`. When ShipEngine says the reference or the rate is already bought (409, or a 400 naming a
//                  duplicate), the label it already sold is read back (by external_shipment_id, or by the rate's shipment) instead of buying again.
//   getLabel       GET /v1/labels/{label_id}; 404 is null.
//   voidLabel      PUT /v1/labels/{label_id}/void, after reading the label: a voided label is returned as it is, a label in transit or delivered
//                  is already_shipped, and so is one ShipEngine will not void (approved: false).
// Every amount goes through toMinorUnits (no float). The key never appears in an error, and redirects are refused so it is never sent elsewhere.
import { fixedDecimal } from "../../format.ts";
import { minorAsNumber, numberAsMinor, sumMinor } from "../../money/money.ts";
import type { MailingAddress } from "../../orders/address.ts";
import { httpTestOrigin, labelTracking, LabelPortError, redact, safeProviderUrl, validateLabelRequest } from "../label-port.ts";
import type { DirectLabelDetails, LabelFormat, LabelPort, LabelRequest, PurchasedLabel } from "../label-port.ts";
import { ShippingRatePortError, sortQuotes, toMinorUnits, validateRateRequest } from "../rate-port.ts";
import type { CustomsItem, Parcel, RateQuote, RateRequest, ShippingRatePort } from "../rate-port.ts";
import { MAX_RESPONSE_BYTES, readBoundedResponseText, ResponseTooLarge } from "./tracking.ts";

export type ShipEngineOptions = {
  apiKey: string;
  baseUrl?: string;
  /** Carrier account ids by carrier code (`usps: "se-123"`): the accounts rates are asked of, and the one a direct label is bought from. */
  carriers: Record<string, string>;
  /** Deadline of a rate request. Default 3s. */
  rateTimeoutMs?: number;
  /** Deadline of a label request. Default 15s. */
  labelTimeoutMs?: number;
  /** The transport; global fetch when absent. Tests and the sandbox verifier inject one. */
  fetch?: typeof fetch;
};

type Json = Record<string, unknown>;
type Reply = { status: number; body: Json };
/** A request that got no answer: the deadline passed, the caller aborted, or the network failed. */
class NoReply extends Error {
  readonly kind: "timeout" | "network" | "oversized";
  constructor(kind: "timeout" | "network" | "oversized") { super(kind); this.kind = kind; }
}

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const LABEL_FORMATS: Record<string, LabelFormat> = { pdf: "pdf", zpl: "zpl", png: "png" };
const SHIPPED = new Set(["in_transit", "delivered", "delivered_to_service_point", "out_for_delivery"]);
/** ShipEngine's external_shipment_id is at most 50 characters; it truncates longer ones, which would merge two references. */
const MAX_REFERENCE = 50;
/** A void refusal that says the parcel is already with the carrier. */
const SHIPPED_REFUSAL = /\b(?:shipped|in[ -]transit|scan(?:ned)?|used|delivered|in use)\b/i;

export class ShipEngineRatesLabels implements ShippingRatePort, LabelPort {
  readonly provider = "shipengine";
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #testOrigin: string | undefined;
  readonly #carriers: Record<string, string>;
  readonly #rateTimeoutMs: number;
  readonly #labelTimeoutMs: number;
  readonly #fetch: typeof fetch | undefined;

  constructor(options: ShipEngineOptions) {
    if (!options.apiKey) throw new Error("ShipEngine needs an API key");
    this.#apiKey = options.apiKey;
    this.#baseUrl = (options.baseUrl ?? "https://api.shipengine.com").replace(/\/+$/, "");
    this.#testOrigin = httpTestOrigin(this.#baseUrl);
    this.#carriers = options.carriers;
    this.#rateTimeoutMs = options.rateTimeoutMs ?? 3_000;
    this.#labelTimeoutMs = options.labelTimeoutMs ?? 15_000;
    this.#fetch = options.fetch;
  }

  // ---- rates ------------------------------------------------------------------------------------------------------------------------------

  async quoteRates(request: RateRequest): Promise<RateQuote[]> {
    validateRateRequest(request);
    const carrierIds = request.carrierIds?.length ? request.carrierIds : Object.values(this.#carriers);
    if (!carrierIds.length) throw new ShippingRatePortError("unavailable", "no ShipEngine carrier account is configured to ask");
    if (request.signal?.aborted) throw new ShippingRatePortError("timeout", "the rate request was aborted");
    const body = {
      rate_options: { carrier_ids: carrierIds },
      shipment: {
        ship_from: address(request.origin), ship_to: address(request.destination), packages: request.parcels.map(pkg),
        ...(request.customs?.length ? { customs: customs(request.customs) } : {}),
      },
    };
    let reply: Reply;
    try {
      reply = await this.#send("POST", "/v1/rates", body, this.#rateTimeoutMs, request.signal);
    } catch (e) {
      throw e instanceof NoReply ? new ShippingRatePortError(e.kind === "timeout" ? "timeout" : "unavailable", `ShipEngine did not answer (${e.kind})`) : e;
    }
    if (reply.status !== 200) throw this.#rateError(reply);
    const response = obj(reply.body.rate_response);
    const rates = Array.isArray(response.rates) ? response.rates : null;
    if (!rates) throw new ShippingRatePortError("unavailable", "ShipEngine answered without rates");
    const shipmentId = str(response.shipment_id) ?? undefined;
    const quotes: RateQuote[] = [];
    for (const raw of rates) {
      const quote = this.#quote(obj(raw), shipmentId);
      if (quote) quotes.push(quote);
    }
    return sortQuotes(quotes, request.currency);
  }

  /** One rate as a quote, or null for a rate with errors or one this adapter cannot read exactly. */
  #quote(rate: Json, shipmentId: string | undefined): RateQuote | null {
    if (rate.validation_status === "invalid" || (Array.isArray(rate.error_messages) && rate.error_messages.length)) return null;
    const rateId = str(rate.rate_id), carrierCode = str(rate.carrier_code), serviceCode = str(rate.service_code);
    const shipping = obj(rate.shipping_amount);
    const currency = str(shipping.currency)?.toUpperCase();
    if (!rateId || !carrierCode || !serviceCode || !currency) return null;
    let amountMinor: number;
    try {
      const parts = [shipping, obj(rate.insurance_amount), obj(rate.confirmation_amount), obj(rate.other_amount)].filter((a) => a.amount !== undefined && a.amount !== null);
      if (parts.some((a) => str(a.currency)?.toUpperCase() !== currency)) return null;
      amountMinor = minorAsNumber(sumMinor(parts.map((a) => numberAsMinor(toMinorUnits(a.amount as string | number, currency)))));
    } catch {
      return null;
    }
    const days = typeof rate.delivery_days === "number" && Number.isInteger(rate.delivery_days) && rate.delivery_days >= 0 ? rate.delivery_days : null;
    const date = str(rate.estimated_delivery_date);
    return {
      provider: this.provider, rateId, ...(shipmentId ? { shipmentId } : {}), carrierCode,
      carrierName: str(rate.carrier_friendly_name) ?? carrierCode, serviceCode, serviceName: str(rate.service_type) ?? serviceCode,
      amountMinor, currency, estimatedDays: days, deliveryDate: date && !Number.isNaN(Date.parse(date)) ? date : null, guaranteed: rate.guaranteed_service === true,
    };
  }

  #rateError(reply: Reply): ShippingRatePortError {
    const message = this.#message(reply);
    if (reply.status === 429) return new ShippingRatePortError("rate_limited", message);
    if (reply.status === 401 || reply.status === 403 || reply.status >= 500) return new ShippingRatePortError("unavailable", message);
    return new ShippingRatePortError(reply.status >= 400 && reply.status < 500 ? "provider_rejected" : "unavailable", message);
  }

  // ---- labels -----------------------------------------------------------------------------------------------------------------------------

  async purchaseLabel(request: LabelRequest): Promise<PurchasedLabel> {
    const purchase = validateLabelRequest(request);
    const format = request.format ?? "pdf";
    const reference = request.reference.trim();
    if (reference.length > MAX_REFERENCE) throw new LabelPortError("rejected", `a ShipEngine label reference is at most ${MAX_REFERENCE} characters`);
    const carrierId = purchase.kind === "direct" ? this.#carriers[purchase.details.carrierCode] : undefined;
    if (purchase.kind === "direct" && !carrierId) throw new LabelPortError("rejected", `no ShipEngine carrier account for ${purchase.details.carrierCode}`);
    const common = { label_format: format, label_layout: "4x6", label_download_type: "url", is_return_label: request.isReturn === true };

    const existing = await this.#boughtForReference(reference);
    if (existing) return existing;

    if (purchase.kind === "rate") {
      const shipmentId = purchase.shipmentId ?? (await this.#rateShipment(purchase.rateId));
      await this.#claim(shipmentId, reference);
      const reply = await this.#labelCall("POST", `/v1/labels/rates/${encodeURIComponent(purchase.rateId)}`, { ...common, external_label_id: reference }, reference);
      if (isDuplicate(reply)) return this.#boughtOnShipment(shipmentId, reference);
      return this.#paid(reply);
    }
    const reply = await this.#labelCall("POST", "/v1/labels", { ...common, shipment: shipment(purchase.details, carrierId!, reference) }, reference);
    if (isDuplicate(reply)) {
      const bought = await this.#boughtForReference(reference);
      if (!bought) throw new LabelPortError("unavailable", "ShipEngine reported the reference as bought but has no label for it");
      return bought;
    }
    return this.#paid(reply);
  }

  async getLabel(labelId: string): Promise<PurchasedLabel | null> {
    if (!labelId?.trim()) return null;
    const reply = await this.#labelCall("GET", `/v1/labels/${encodeURIComponent(labelId)}`);
    if (reply.status === 404) return null;
    return this.#label(this.#expect(reply, [200]));
  }

  async voidLabel(labelId: string): Promise<PurchasedLabel> {
    const label = labelId?.trim() ? await this.#labelCall("GET", `/v1/labels/${encodeURIComponent(labelId)}`) : { status: 404, body: {} };
    if (label.status === 404) throw new LabelPortError("not_found", "ShipEngine has no such label");
    const current = this.#expect(label, [200]);
    const status = labelStatus(current);
    if (status === "voided") return this.#label(current);
    if (status === "failed") throw new LabelPortError("rejected", "ShipEngine never made this label (status error): there is nothing to void");
    if (SHIPPED.has(String(current.tracking_status))) throw new LabelPortError("already_shipped", "the carrier has scanned the parcel");
    const reply = await this.#labelCall("PUT", `/v1/labels/${encodeURIComponent(labelId)}/void`, {});
    if (reply.status === 404) throw new LabelPortError("not_found", "ShipEngine has no such label");
    const outcome = this.#expect(reply, [200]);
    if (outcome.approved !== true) {
      const why = redact(String(outcome.message ?? ""), this.#apiKey);
      throw new LabelPortError(SHIPPED_REFUSAL.test(why) ? "already_shipped" : "rejected", `ShipEngine will not void the label: ${why}`);
    }
    return { ...this.#label(current), status: "voided" };
  }

  /**
   * The live label ShipEngine already sold under `reference`, or null when it has none. A label that does not carry the reference is never
   * returned, and a voided or failed one spends the reference: both are refused.
   */
  async #boughtForReference(reference: string): Promise<PurchasedLabel | null> {
    const reply = await this.#labelCall("GET", `/v1/labels/external_shipment_id/${encodeURIComponent(reference)}`);
    if (reply.status === 404) return null;
    const raw = this.#expect(reply, [200]);
    if (!carries(raw, reference)) throw new LabelPortError("rejected", "ShipEngine answered the reference with a label bought for a different reference");
    return this.#owned(raw);
  }

  /** The shipment a quoted rate belongs to. */
  async #rateShipment(rateId: string): Promise<string> {
    const reply = await this.#labelCall("GET", `/v1/rates/${encodeURIComponent(rateId)}`);
    if (reply.status === 404) throw new LabelPortError("rejected", "ShipEngine has no such rate");
    const shipmentId = str(this.#expect(reply, [200]).shipment_id);
    if (!shipmentId) throw new LabelPortError("unavailable", "ShipEngine answered with a rate that names no shipment");
    return shipmentId;
  }

  /**
   * Makes the rate's shipment carry `reference` as its external_shipment_id, so the label bought on it is found by the reference, and no other
   * reference can buy it. A shipment that carries another reference, or that is already bought (ShipEngine refuses to update it), is refused.
   */
  async #claim(shipmentId: string, reference: string): Promise<void> {
    const path = `/v1/shipments/${encodeURIComponent(shipmentId)}`;
    const read = await this.#labelCall("GET", path);
    if (read.status === 404) throw new LabelPortError("rejected", "ShipEngine has no such shipment");
    const current = this.#expect(read, [200]);
    const held = str(current.external_shipment_id);
    if (held === reference) return;
    if (held) throw new LabelPortError("rejected", "rate/shipment already purchased for a different reference");
    const update = await this.#labelCall("PUT", path, { ...current, external_shipment_id: reference });
    if (update.status === 409) throw new LabelPortError("rejected", "rate/shipment already purchased for a different reference");
    this.#expect(update, [200]);
  }

  /** The label ShipEngine already sold on a rate's shipment, when it is live and carries `reference`. */
  async #boughtOnShipment(shipmentId: string, reference: string): Promise<PurchasedLabel> {
    const list = this.#expect(await this.#labelCall("GET", `/v1/labels?shipment_id=${encodeURIComponent(shipmentId)}&sort_by=created_at&sort_dir=desc`), [200]);
    const labels = (Array.isArray(list.labels) ? list.labels : []).map(obj);
    const ours = labels.filter((l) => carries(l, reference));
    const live = ours.find((l) => labelStatus(l) === "purchased");
    if (live) return this.#label(live, true);
    if (ours.length) return this.#owned(ours[0]);
    if (labels.length) throw new LabelPortError("rejected", "rate/shipment already purchased for a different reference");
    throw new LabelPortError("unavailable", "ShipEngine reported the rate as bought but has no label for it");
  }

  /** A label already bought under the caller's reference: returned when live; a voided or failed one spends the reference. */
  #owned(raw: Json): PurchasedLabel {
    const status = labelStatus(raw);
    if (status === "purchased") return this.#label(raw, true);
    throw new LabelPortError("rejected", `the reference's ShipEngine label is ${status}: buy the replacement under a new reference`);
  }

  /** The label a purchase call just paid for. ShipEngine took the money, so a label it cannot read is purchased_unreadable, never a retry. */
  #paid(reply: Reply): PurchasedLabel {
    if (reply.status !== 200 && reply.status !== 201) this.#expect(reply, [200, 201]);
    const label = this.#label(reply.body, true);
    if (label.status === "failed") throw new LabelPortError("rejected", "ShipEngine could not make the label (status error) and charged nothing: buy it under a new reference");
    return label;
  }

  /**
   * A ShipEngine label as a PurchasedLabel. `paid`: the label was bought for the caller (a purchase or its readback), so one this adapter cannot
   * read is purchased_unreadable, carrying the label id when there is one; elsewhere it is unavailable.
   */
  #label(raw: Json, paid = false): PurchasedLabel {
    const labelId = str(raw.label_id);
    const unreadable = (message: string) => paid
      ? new LabelPortError("purchased_unreadable", `ShipEngine bought the label but ${message}`, labelId ? { labelId } : {})
      : new LabelPortError("unavailable", `ShipEngine answered with a label ${message}`);
    const cost = obj(raw.shipment_cost);
    const currency = str(cost.currency)?.toUpperCase();
    if (!labelId) throw unreadable("named no label id");
    if (!currency || cost.amount === undefined || cost.amount === null) throw unreadable("gave no cost this adapter can read");
    let costMinor: number;
    try {
      costMinor = toMinorUnits(cost.amount as string | number, currency);
    } catch {
      throw unreadable("gave a cost this adapter cannot read exactly");
    }
    const format = LABEL_FORMATS[String(raw.label_format).toLowerCase()] ?? "pdf";
    const download = obj(raw.label_download);
    const number = str(raw.tracking_number);
    const shipmentId = str(raw.shipment_id);
    return {
      provider: this.provider, labelId, ...(shipmentId ? { shipmentId } : {}), status: labelStatus(raw),
      tracking: labelTracking(str(raw.carrier_code), null, number, safeProviderUrl(raw.tracking_url, this.#testOrigin)),
      format, labelUrl: safeProviderUrl(download[format] ?? download.href, this.#testOrigin), costMinor, currency, isReturn: raw.is_return_label === true,
    };
  }

  /** A label call's reply. No answer is "unavailable"; 429 is "rate_limited"; refused credentials and 5xx are "unavailable". */
  async #labelCall(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<Reply> {
    let reply: Reply;
    try {
      reply = await this.#send(method, path, body, this.#labelTimeoutMs, undefined, idempotencyKey);
    } catch (e) {
      throw e instanceof NoReply ? new LabelPortError("unavailable", `ShipEngine did not answer (${e.kind})`) : e;
    }
    if (reply.status === 429) throw new LabelPortError("rate_limited", this.#message(reply));
    if (reply.status === 401 || reply.status === 403 || reply.status >= 500) throw new LabelPortError("unavailable", this.#message(reply));
    return reply;
  }

  #expect(reply: Reply, ok: number[]): Json {
    if (ok.includes(reply.status)) return reply.body;
    throw new LabelPortError(reply.status >= 400 && reply.status < 500 ? "rejected" : "unavailable", this.#message(reply));
  }

  // ---- HTTP -------------------------------------------------------------------------------------------------------------------------------

  async #send(method: string, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal, idempotencyKey?: string): Promise<Reply> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const headers: Record<string, string> = { "API-Key": this.#apiKey, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    let response: Response;
    try {
      response = await (this.#fetch ?? fetch)(`${this.#baseUrl}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
    } catch (e) {
      throw new NoReply(deadline.aborted || signal?.aborted || (e as Error)?.name === "AbortError" || (e as Error)?.name === "TimeoutError" ? "timeout" : "network");
    }
    let text: string;
    try {
      text = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);
    } catch (e) {
      if (e instanceof ResponseTooLarge) throw new NoReply("oversized");
      throw new NoReply(deadline.aborted || signal?.aborted ? "timeout" : "network");
    }
    let parsed: unknown = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { message: text.slice(0, 200) }; }
    return { status: response.status, body: obj(parsed) };
  }

  #message(reply: Reply): string {
    const first = obj(Array.isArray(reply.body.errors) ? reply.body.errors[0] : undefined);
    const detail = str(first.message) ?? str(reply.body.message) ?? "";
    return redact(`ShipEngine answered ${reply.status}${detail ? `: ${detail}` : ""}`, this.#apiKey);
  }
}

/** ShipEngine's label status (processing, completed, voided, error) as the port's: `error` is a label ShipEngine failed to make. */
function labelStatus(raw: Json): PurchasedLabel["status"] {
  if (raw.voided === true || raw.status === "voided") return "voided";
  return raw.status === "error" ? "failed" : "purchased";
}

/** Whether a ShipEngine label was bought under `reference`: its shipment's external_shipment_id, or its own external_label_id. */
function carries(raw: Json, reference: string): boolean {
  return str(raw.external_shipment_id) === reference || str(raw.external_label_id) === reference;
}

/** ShipEngine's answer to buying what is already bought: 409, or a 400 whose error names a duplicate or an already-used rate. */
function isDuplicate(reply: Reply): boolean {
  if (reply.status === 409) return true;
  if (reply.status !== 400) return false;
  const errors = (Array.isArray(reply.body.errors) ? reply.body.errors : []).map(obj);
  return errors.some((e) => /duplicate|already (?:exists|been purchased|purchased|used)/i.test(`${e.error_code ?? ""} ${e.message ?? ""}`));
}

function address(a: MailingAddress) {
  return {
    name: a.name ?? a.company ?? "", company_name: a.company ?? undefined, phone: a.phone ?? "", address_line1: a.address1 ?? "", address_line2: a.address2 ?? undefined,
    city_locality: a.city ?? "", state_province: a.provinceCode ?? a.province ?? "", postal_code: a.zip ?? "", country_code: a.countryCode ?? "",
    address_residential_indicator: "unknown",
  };
}

/** Millimetres as centimetres, written with at most one decimal (a millimetre is the finest a parcel is measured in). */
const cm = (mm: number) => Number((mm / 10).toFixed(1));

function pkg(p: Parcel) {
  const dims = p.lengthMm && p.widthMm && p.heightMm ? { dimensions: { unit: "centimeter", length: cm(p.lengthMm), width: cm(p.widthMm), height: cm(p.heightMm) } } : {};
  return { weight: { value: p.weightGrams, unit: "gram" }, ...dims };
}

function customs(items: CustomsItem[]) {
  return {
    contents: "merchandise", non_delivery: "return_to_sender",
    customs_items: items.map((i) => ({
      description: i.description, quantity: i.quantity, value: { currency: i.currency.toLowerCase(), amount: Number(fixedDecimal(i.valueMinor, i.currency)) },
      weight: { value: i.weightGrams, unit: "gram" }, harmonized_tariff_code: i.hsCode, country_of_origin: i.countryOfOrigin,
    })),
  };
}

function shipment(d: DirectLabelDetails, carrierId: string, reference: string) {
  return {
    carrier_id: carrierId, service_code: d.serviceCode, external_shipment_id: reference, ship_from: address(d.origin), ship_to: address(d.destination), packages: [pkg(d.parcel)],
    ...(d.customs?.length ? { customs: customs(d.customs) } : {}),
  };
}
