// EasyPost as a ShippingRatePort and a LabelPort (https://docs.easypost.com/docs/shipments). Auth is HTTP Basic with the key as the user name.
// A label is a bought EasyPost Shipment, so a label's id is its shipment's id.
//
//   quoteRates     POST /v2/shipments: one parcel per shipment (grams as ounces, millimetres as inches, customs_info when given, `reference`
//                  when the request names one). Each quote carries its shipmentId, which buying the rate needs. An unexpected 4xx (a
//                  deactivated carrier account) is provider_rejected.
//   purchaseLabel  EasyPost does not keep references unique and cannot filter shipments by one, so the lookup is ours: the most recent purchased
//                  shipments (GET /v2/shipments?purchased=true&page_size=100) are searched for one whose `reference` is this reference. A live
//                  one is returned and nothing is paid (a refunded one spends the reference and is refused).
//                  From a rate: the quote's shipment is read first. One that carries another reference is refused; one already bought is
//                  returned only when it carries this reference (a bought shipment without it cannot be told apart from another
//                  fulfilment's, so it is refused). Then POST /v2/shipments/{shipmentId}/buy { rate: { id } }; a shipment bought meanwhile
//                  (SHIPMENT.POSTAGE.EXISTS) is read back under the same rules. Direct: a shipment is made with `reference`, `is_return` and the
//                  label format, and its rate for the carrier service bought. Writes send `Idempotency-Key`.
//                  When the label is not yet in the format asked for, GET /v2/shipments/{id}/label?file_format= converts it; that failing after
//                  the buy, or a bought label that cannot be read, is purchased_unreadable with the shipment id.
//   getLabel       GET /v2/shipments/{id}; 404, or a shipment with no postage, is null.
//   voidLabel      POST /v2/shipments/{id}/refund, after reading the shipment: refund submitted or refunded is voided (and asking again returns it
//                  as it is); a refund the carrier rejected (now or before), or a parcel already moving, is already_shipped.
// Every amount goes through toMinorUnits (no float). The key never appears in an error, and redirects are refused so it is never sent elsewhere.
import { fixedDecimal } from "../../format.ts";
import { multiplyMinor, numberAsMinor, sumMinor } from "../../money/money.ts";
import type { MailingAddress } from "../../orders/address.ts";
import { httpTestOrigin, labelTracking, LabelPortError, redact, safeProviderUrl, validateLabelRequest } from "../label-port.ts";
import type { DirectLabelDetails, LabelFormat, LabelPort, LabelRequest, PurchasedLabel } from "../label-port.ts";
import { ShippingRatePortError, sortQuotes, toMinorUnits, validateRateRequest } from "../rate-port.ts";
import type { CustomsItem, Parcel, RateQuote, RateRequest, ShippingRatePort } from "../rate-port.ts";

export type EasyPostOptions = {
  apiKey: string;
  /** The name quotes and labels carry: Archway Shipping's managed accounts are EasyPost accounts under a name of their own. Default easypost. */
  provider?: "easypost" | "archway_shipping";
  baseUrl?: string;
  /** Carrier account ids to quote from; every account on the EasyPost key when absent. */
  carrierAccounts?: string[];
  /** Deadline of a rate request. Default 3s. */
  rateTimeoutMs?: number;
  /** Deadline of a label request. Default 15s. */
  labelTimeoutMs?: number;
  /** The transport; global fetch when absent. Tests and the sandbox verifier inject one. */
  fetch?: typeof fetch;
};

type Json = Record<string, unknown>;
type Reply = { status: number; body: Json };
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
class ResponseTooLarge extends Error {}
class NoReply extends Error {
  readonly kind: "timeout" | "network" | "oversized";
  constructor(kind: "timeout" | "network" | "oversized") { super(kind); this.kind = kind; }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new ResponseTooLarge();
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new ResponseTooLarge();
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new ResponseTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
/** EasyPost's carrier names ("USPS", "FedEx", "DHLExpress") as carrier codes: lower case, words joined by `_`. */
export const carrierCode = (carrier: string) => carrier.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const URL_FIELD: Record<LabelFormat, string> = { pdf: "label_pdf_url", zpl: "label_zpl_url", png: "label_url" };
const REFUNDED = new Set(["submitted", "refunded"]);
const MOVING = new Set(["in_transit", "out_for_delivery", "delivered", "available_for_pickup", "return_to_sender"]);
const MAX_DEDUP_PAGES = 5;
const GRAMS_PER_OUNCE = 28.349523125;
/** Up to the next ten-thousandth: a parcel is never declared lighter or smaller than it is. */
const up = (n: number) => Math.ceil(n * 10_000) / 10_000;

export class EasyPostRatesLabels implements ShippingRatePort, LabelPort {
  readonly provider: "easypost" | "archway_shipping";
  readonly #apiKey: string;
  readonly #auth: string;
  readonly #baseUrl: string;
  readonly #testOrigin: string | undefined;
  readonly #carrierAccounts: string[] | undefined;
  readonly #rateTimeoutMs: number;
  readonly #labelTimeoutMs: number;
  readonly #fetch: typeof fetch | undefined;

  constructor(options: EasyPostOptions) {
    if (!options.apiKey) throw new Error("EasyPost needs an API key");
    this.provider = options.provider ?? "easypost";
    this.#apiKey = options.apiKey;
    this.#auth = Buffer.from(`${options.apiKey}:`).toString("base64");
    this.#baseUrl = (options.baseUrl ?? "https://api.easypost.com").replace(/\/+$/, "");
    this.#testOrigin = httpTestOrigin(this.#baseUrl);
    this.#carrierAccounts = options.carrierAccounts;
    this.#rateTimeoutMs = options.rateTimeoutMs ?? 3_000;
    this.#labelTimeoutMs = options.labelTimeoutMs ?? 15_000;
    this.#fetch = options.fetch;
  }

  // ---- rates ------------------------------------------------------------------------------------------------------------------------------

  async quoteRates(request: RateRequest & { eelPfc?: string }): Promise<RateQuote[]> {
    validateRateRequest(request);
    if (request.parcels.length > 1) throw new ShippingRatePortError("rejected", "EasyPost quotes one parcel per shipment");
    if (request.signal?.aborted) throw new ShippingRatePortError("timeout", "the rate request was aborted");
    const accounts = request.carrierIds?.length ? request.carrierIds : this.#carrierAccounts;
    const body = {
      shipment: {
        from_address: address(request.origin), to_address: address(request.destination), parcel: parcel(request.parcels[0]),
        ...(request.customs?.length ? { customs_info: customsInfo(request.customs, request.origin, request.eelPfc) } : {}),
        ...(accounts?.length ? { carrier_accounts: accounts } : {}),
        ...(request.reference ? { reference: request.reference.trim() } : {}),
      },
    };
    let reply: Reply;
    try {
      reply = await this.#send("POST", "/v2/shipments", body, this.#rateTimeoutMs, request.signal);
    } catch (e) {
      throw e instanceof NoReply ? new ShippingRatePortError(e.kind === "timeout" ? "timeout" : "unavailable", `EasyPost did not answer (${e.kind})`) : e;
    }
    if (reply.status !== 200 && reply.status !== 201) {
      const message = this.#message(reply);
      if (reply.status === 429) throw new ShippingRatePortError("rate_limited", message);
      throw new ShippingRatePortError(reply.status >= 400 && reply.status < 500 && reply.status !== 401 && reply.status !== 403 ? "provider_rejected" : "unavailable", message);
    }
    const shipmentId = str(reply.body.id);
    if (!shipmentId || !Array.isArray(reply.body.rates)) throw new ShippingRatePortError("unavailable", "EasyPost answered without a shipment's rates");
    const quotes: RateQuote[] = [];
    for (const raw of reply.body.rates) {
      const quote = this.#quote(obj(raw), shipmentId);
      if (quote) quotes.push(quote);
    }
    return sortQuotes(quotes, request.currency);
  }

  #quote(rate: Json, shipmentId: string): RateQuote | null {
    const rateId = str(rate.id), carrier = str(rate.carrier), service = str(rate.service), currency = str(rate.currency)?.toUpperCase();
    if (!rateId || !carrier || !service || !currency || !carrierCode(carrier)) return null;
    let amountMinor: number;
    try {
      amountMinor = toMinorUnits(rate.rate as string | number, currency);
    } catch {
      return null;
    }
    const days = typeof rate.delivery_days === "number" && Number.isInteger(rate.delivery_days) && rate.delivery_days >= 0 ? rate.delivery_days : null;
    const date = str(rate.delivery_date);
    return {
      provider: this.provider, rateId, shipmentId: str(rate.shipment_id) ?? shipmentId, carrierCode: carrierCode(carrier), carrierName: carrier,
      serviceCode: service, serviceName: service.replace(/([a-z])([A-Z])/g, "$1 $2"), amountMinor, currency, estimatedDays: days,
      deliveryDate: date && !Number.isNaN(Date.parse(date)) ? date : null, guaranteed: rate.delivery_date_guaranteed === true,
    };
  }

  // ---- labels -----------------------------------------------------------------------------------------------------------------------------

  async purchaseLabel(request: LabelRequest & { eelPfc?: string }): Promise<PurchasedLabel> {
    const purchase = validateLabelRequest(request);
    const format = request.format ?? "pdf";
    const reference = request.reference.trim();
    if (purchase.kind === "rate") {
      if (!purchase.shipmentId) throw new LabelPortError("rejected", "an EasyPost rate is bought on its shipment: give the quote's shipmentId");
      if (request.isReturn) throw new LabelPortError("rejected", "an EasyPost return label is bought directly: a shipment is made a return when it is made");
    }
    const existing = await this.#purchasedFor(reference);
    if (existing) return this.#inFormat(this.#owned(existing), format);

    if (purchase.kind === "rate") {
      const read = await this.#labelCall("GET", `/v2/shipments/${encodeURIComponent(purchase.shipmentId!)}`);
      if (read.status === 404) throw new LabelPortError("rejected", "EasyPost has no such shipment");
      const quoted = this.#expect(read, [200]);
      const held = str(quoted.reference);
      if (held && held !== reference) throw new LabelPortError("rejected", "rate/shipment already purchased for a different reference");
      if (hasPostage(quoted)) return this.#inFormat(this.#readBack(quoted, reference), format);
      return this.#buy(purchase.shipmentId!, purchase.rateId, format, reference);
    }
    const made = await this.#labelCall("POST", "/v2/shipments", { shipment: newShipment(purchase.details, reference, format, request.isReturn === true, request.eelPfc) }, `${reference}:shipment`);
    const shipment = this.#expect(made, [200, 201]);
    const id = str(shipment.id);
    if (!id) throw new LabelPortError("unavailable", "EasyPost answered with a shipment that has no id");
    const rate = (Array.isArray(shipment.rates) ? shipment.rates : []).map(obj).find((r) =>
      carrierCode(String(r.carrier ?? "")) === carrierCode(purchase.details.carrierCode) && String(r.service ?? "").toLowerCase() === purchase.details.serviceCode.toLowerCase());
    const rateId = str(rate?.id);
    if (!rateId) throw new LabelPortError("rejected", `EasyPost has no ${purchase.details.carrierCode} ${purchase.details.serviceCode} rate for the parcel`);
    return this.#buy(id, rateId, format, reference);
  }

  async getLabel(labelId: string): Promise<PurchasedLabel | null> {
    const shipment = await this.#bought(labelId);
    return shipment ? this.#label(shipment) : null;
  }

  async voidLabel(labelId: string): Promise<PurchasedLabel> {
    const shipment = await this.#bought(labelId);
    if (!shipment) throw new LabelPortError("not_found", "EasyPost has no such label");
    if (REFUNDED.has(String(shipment.refund_status))) return this.#label(shipment);
    if (shipment.refund_status === "rejected") throw new LabelPortError("already_shipped", "the carrier has already refused a refund for this label");
    if (MOVING.has(String(shipment.status))) throw new LabelPortError("already_shipped", "the carrier has scanned the parcel");
    const reply = await this.#labelCall("POST", `/v2/shipments/${encodeURIComponent(labelId)}/refund`, {});
    if (reply.status === 404) throw new LabelPortError("not_found", "EasyPost has no such label");
    const refunded = this.#expect(reply, [200, 201]);
    if (!REFUNDED.has(String(refunded.refund_status))) throw new LabelPortError("already_shipped", `EasyPost refused the refund (${String(refunded.refund_status)})`);
    return this.#label(refunded);
  }

  /** The bought shipment with this id, or null when EasyPost has none or it has no postage. */
  async #bought(labelId: string): Promise<Json | null> {
    if (!labelId?.trim()) return null;
    const reply = await this.#labelCall("GET", `/v2/shipments/${encodeURIComponent(labelId)}`);
    if (reply.status === 404) return null;
    const shipment = this.#expect(reply, [200]);
    return hasPostage(shipment) ? shipment : null;
  }

  /**
   * The most recent purchased shipment whose reference is `reference`, or null. EasyPost neither keeps references unique nor filters by one, so
   * up to MAX_DEDUP_PAGES pages of purchased shipments (500 newest) are searched via EasyPost's `before_id` cursor.
   */
  async #purchasedFor(reference: string): Promise<Json | null> {
    let beforeId: string | null = null;
    for (let page = 0; page < MAX_DEDUP_PAGES; page++) {
      const path = `/v2/shipments?purchased=true&page_size=100${beforeId ? `&before_id=${encodeURIComponent(beforeId)}` : ""}`;
      const list = this.#expect(await this.#labelCall("GET", path), [200]);
      const shipments = (Array.isArray(list.shipments) ? list.shipments : []).map(obj);
      const found = shipments.find((s) => s.reference === reference && hasPostage(s));
      if (found) return found;
      if (list.has_more !== true || shipments.length === 0) return null;
      const nextBeforeId = str(shipments[shipments.length - 1].id);
      if (!nextBeforeId || nextBeforeId === beforeId) return null;
      beforeId = nextBeforeId;
    }
    return null;
  }

  /** A shipment bought under the caller's reference, when its postage is live; a refunded one spends the reference. */
  #owned(shipment: Json): Json {
    if (REFUNDED.has(String(shipment.refund_status))) {
      throw new LabelPortError("rejected", "the reference's EasyPost label is refunded: buy the replacement under a new reference");
    }
    return shipment;
  }

  /** A quote's shipment found bought: the caller's only when it carries the caller's reference. */
  #readBack(shipment: Json, reference: string): Json {
    if (shipment.reference !== reference) throw new LabelPortError("rejected", "rate/shipment already purchased for a different reference");
    return this.#owned(shipment);
  }

  /** Buys `rateId` on the shipment, or reads it back when it was bought meanwhile, then makes sure the label is in `format`. */
  async #buy(shipmentId: string, rateId: string, format: LabelFormat, reference: string): Promise<PurchasedLabel> {
    const path = `/v2/shipments/${encodeURIComponent(shipmentId)}`;
    const reply = await this.#labelCall("POST", `${path}/buy`, { rate: { id: rateId } }, reference);
    if (reply.status === 422 && obj(reply.body.error).code === "SHIPMENT.POSTAGE.EXISTS") {
      return this.#inFormat(this.#readBack(this.#expect(await this.#labelCall("GET", path), [200]), reference), format);
    }
    if (reply.status === 404) throw new LabelPortError("rejected", "EasyPost has no such shipment");
    return this.#inFormat(this.#expect(reply, [200, 201]), format);
  }

  /** A bought shipment's label in `format`, converted by EasyPost when it is not yet. The label is paid for: a failed conversion is purchased_unreadable. */
  async #inFormat(shipment: Json, format: LabelFormat): Promise<PurchasedLabel> {
    const label = this.#label(shipment, true, format);
    if (label.format === format) return label;
    const { labelId } = label;
    let converted: Json;
    try {
      converted = this.#expect(await this.#labelCall("GET", `/v2/shipments/${encodeURIComponent(labelId)}/label?file_format=${format.toUpperCase()}`), [200]);
    } catch (e) {
      throw new LabelPortError("purchased_unreadable", `EasyPost bought the label but could not make it ${format}: ${e instanceof Error ? e.message : "no answer"}`, { labelId });
    }
    const result = this.#label(converted, true, format);
    if (result.format !== format) throw new LabelPortError("purchased_unreadable", `EasyPost bought the label but gave no ${format} file`, { labelId });
    return result;
  }

  /**
   * An EasyPost shipment as a PurchasedLabel. `paid`: the label was bought for the caller (a purchase or its readback), so one this adapter cannot
   * read is purchased_unreadable, carrying the shipment id when there is one; elsewhere it is unavailable. `want`: the format the caller asked
   * for, reported when the label has a file in it (a label converted to PDF may still carry its ZPL file).
   */
  #label(shipment: Json, paid = false, want?: LabelFormat): PurchasedLabel {
    const labelId = str(shipment.id);
    const unreadable = (message: string) => paid
      ? new LabelPortError("purchased_unreadable", `EasyPost bought the label but ${message}`, labelId ? { labelId } : {})
      : new LabelPortError("unavailable", `EasyPost answered with a label ${message}`);
    const selected = obj(shipment.selected_rate);
    const currency = str(selected.currency)?.toUpperCase();
    if (!labelId) throw unreadable("named no shipment id");
    if (!currency || selected.rate === undefined || selected.rate === null) throw unreadable("gave no cost this adapter can read");
    let costMinor: number;
    try {
      costMinor = toMinorUnits(selected.rate as string | number, currency);
    } catch {
      throw unreadable("gave a cost this adapter cannot read exactly");
    }
    const postage = obj(shipment.postage_label);
    const format: LabelFormat = want && str(postage[URL_FIELD[want]]) ? want : str(postage.label_zpl_url) ? "zpl" : str(postage.label_pdf_url) ? "pdf" : "png";
    const carrier = str(selected.carrier);
    return {
      provider: this.provider, labelId, shipmentId: labelId, status: REFUNDED.has(String(shipment.refund_status)) ? "voided" : "purchased",
      tracking: labelTracking(carrier, carrier, str(shipment.tracking_code), safeProviderUrl(obj(shipment.tracker).public_url, this.#testOrigin)),
      format, labelUrl: safeProviderUrl(postage[URL_FIELD[format]], this.#testOrigin), costMinor, currency, isReturn: shipment.is_return === true,
    };
  }

  async #labelCall(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<Reply> {
    let reply: Reply;
    try {
      reply = await this.#send(method, path, body, this.#labelTimeoutMs, undefined, idempotencyKey);
    } catch (e) {
      throw e instanceof NoReply ? new LabelPortError("unavailable", `EasyPost did not answer (${e.kind})`) : e;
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
    const headers: Record<string, string> = { authorization: `Basic ${this.#auth}`, accept: "application/json" };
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
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { error: { message: text.slice(0, 200) } }; }
    return { status: response.status, body: obj(parsed) };
  }

  #message(reply: Reply): string {
    const error = obj(reply.body.error);
    const detail = [str(error.code), str(error.message)].filter(Boolean).join(" ");
    return redact(redact(`EasyPost answered ${reply.status}${detail ? `: ${detail}` : ""}`, this.#apiKey), this.#auth);
  }
}

/** Whether a shipment has been bought: it has postage. */
function hasPostage(shipment: Json): boolean {
  return Boolean(str(obj(shipment.postage_label).id) || str(obj(shipment.postage_label).label_url));
}

function address(a: MailingAddress) {
  return {
    name: a.name ?? undefined, company: a.company ?? undefined, street1: a.address1 ?? "", street2: a.address2 ?? undefined, city: a.city ?? "",
    state: a.provinceCode ?? a.province ?? "", zip: a.zip ?? "", country: a.countryCode ?? "", phone: a.phone ?? undefined,
  };
}

function parcel(p: Parcel) {
  const inches = (mm: number) => up(mm / 25.4);
  const dims = p.lengthMm && p.widthMm && p.heightMm ? { length: inches(p.lengthMm), width: inches(p.widthMm), height: inches(p.heightMm) } : {};
  return { weight: up(p.weightGrams / GRAMS_PER_OUNCE), ...dims };
}

const US_NOEEI_MAX_MINOR = 250_000n;

/** EasyPost's customs items carry the line's total value and weight; Commerce's carry one unit's. */
function customsInfo(items: CustomsItem[], origin: MailingAddress, explicitEelPfc?: string) {
  const provided = typeof explicitEelPfc === "string" && explicitEelPfc.trim() ? explicitEelPfc.trim() : undefined;
  const totalUsdMinor = origin.countryCode?.toUpperCase() === "US" && items.every((i) => i.currency.toUpperCase() === "USD")
    ? sumMinor(items.map((i) => multiplyMinor(numberAsMinor(i.valueMinor), BigInt(i.quantity))))
    : null;
  const eelPfc = provided ?? (totalUsdMinor !== null && totalUsdMinor <= US_NOEEI_MAX_MINOR ? "NOEEI 30.37(a)" : undefined);
  return {
    contents_type: "merchandise", customs_certify: true, customs_signer: origin.name ?? origin.company ?? "", non_delivery_option: "return", restriction_type: "none",
    ...(eelPfc ? { eel_pfc: eelPfc } : {}),
    customs_items: items.map((i) => ({
      description: i.description, quantity: i.quantity, value: fixedDecimal(multiplyMinor(numberAsMinor(i.valueMinor), BigInt(i.quantity)), i.currency),
      currency: i.currency, weight: up((i.weightGrams * i.quantity) / GRAMS_PER_OUNCE), hs_tariff_number: i.hsCode, origin_country: i.countryOfOrigin,
    })),
  };
}

function newShipment(d: DirectLabelDetails, reference: string, format: LabelFormat, isReturn: boolean, eelPfc?: string) {
  return {
    reference, is_return: isReturn, from_address: address(d.origin), to_address: address(d.destination), parcel: parcel(d.parcel),
    options: { label_format: format.toUpperCase() },
    ...(d.customs?.length ? { customs_info: customsInfo(d.customs, d.origin, eelPfc) } : {}),
  };
}
