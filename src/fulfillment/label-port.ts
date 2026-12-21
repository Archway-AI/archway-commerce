// The label port: buys, reads and voids shipping labels (outbound and prepaid return) through a label provider (ShipEngine, EasyPost, ...).
// Nothing outside this file's adapters knows a provider's API.
//
// Contract (src/fulfillment/label-contract.ts holds the tests every adapter must pass):
//   purchaseLabel  idempotent on `reference` (the fulfilment's or the return's id): asking again returns the first label, it never pays twice, even
//                  when the retry carries a fresh quote (a new `rateId`) after the first call timed out having paid. Before paying, the adapter
//                  looks for a live label already bought under the reference and returns it. A label read back from the provider is only ever
//                  returned when the provider has it under this very reference: a rate or shipment already bought for another reference is
//                  "rejected", never handed to the second caller. A reference buys at most one label: once its label is voided (or the
//                  provider failed to make it), buying again under it is "rejected"; buy the replacement under a new reference.
//                  A label is bought from a quoted rate (`rateId`, with its `shipmentId` where the provider has one) or directly from the
//                  addresses, the parcel and a carrier service. A request with neither, with no reference, with a parcel measured on only some
//                  sides, or with customs that are not whole minor units of a currency Commerce holds is "rejected" before any I/O.
//                  "purchased_unreadable" means the provider took the money but its answer could not be read (or the label could not be put in
//                  the asked format): the error carries the provider's `labelId` when it is known. Never buy again for that reference; read the
//                  label with getLabel, or fix it in the provider's dashboard.
//   getLabel       the label as the provider has it now, or null for an id the provider never saw.
//   voidLabel      asks the provider for the postage back. Voiding twice is not an error. An id the provider never saw is "not_found"; a parcel
//                  the carrier has already scanned (or a refund the carrier has refused) is "already_shipped".
// Tracking comes back resolved the way a fulfilment stores it (carriers.ts resolveTracking), and a label URL is only ever an https URL.
//
// What callers must do (the port cannot do it for them):
//   - Serialize purchases per reference: at most one purchaseLabel call in flight for a reference (a row lock on the fulfilment or its outbox row).
//     The provider lookups make retries safe, not concurrent racing calls.
//   - On the rate path, persist (reference -> shipmentId, rateId) before calling purchaseLabel, and retry with that same pair. Quote with
//     RateRequest.reference set to the label's reference: EasyPost writes it on the quote's shipment, which is how a retry with a fresh quote
//     finds the label already bought, and how a shipment bought without it is told apart (it is refused, never guessed at).
//   - A label with `labelUrl: null` is bought and valid: the provider gave no file URL that is safe to open. Do not buy again; an operator
//     downloads the file from the provider's dashboard by `labelId` (ShipEngine label id, EasyPost shipment id).
import { carrierByCompany, resolveTracking } from "./carriers.ts";
import type { Tracking } from "./port.ts";
import type { MailingAddress } from "../orders/address.ts";
import { validateCustoms, validateParcel } from "./rate-port.ts";
import type { CustomsItem, Parcel, Reject } from "./rate-port.ts";

export type LabelFormat = "pdf" | "zpl" | "png";
export const LABEL_FORMATS: readonly LabelFormat[] = ["pdf", "zpl", "png"];

export type DirectLabelDetails = {
  origin: MailingAddress;
  destination: MailingAddress;
  parcel: Parcel;
  carrierCode: string;
  serviceCode: string;
  customs?: CustomsItem[];
};

export type LabelRequest = {
  /** The fulfilment's or the return's id: the provider's idempotency key. */
  reference: string;
  /** A rate quoted by the same provider's ShippingRatePort. */
  rateId?: string;
  /** The provider shipment the rate belongs to (RateQuote.shipmentId). */
  shipmentId?: string;
  format?: LabelFormat;
  /** A prepaid return label: the customer sends the parcel back to the shop. */
  isReturn?: boolean;
} & Partial<DirectLabelDetails>;

export type PurchasedLabel = {
  provider: string;
  /** The provider's id for the label, for getLabel and voidLabel. */
  labelId: string;
  shipmentId?: string;
  /** `failed`: the provider could not make the label and charged nothing (ShipEngine's status `error`). */
  status: "purchased" | "voided" | "failed";
  tracking: Tracking;
  format: LabelFormat;
  /** Where the label file is: always an https URL, or null when the provider gave none that is safe to open. */
  labelUrl: string | null;
  /** What the label cost, in minor units of `currency`. */
  costMinor: number;
  currency: string;
  isReturn: boolean;
};

/**
 * `purchased_unreadable`: money moved (the provider bought the label) but its answer could not be read or the label could not be put in the asked
 * format. `labelId` names the label when the provider gave one. Never buy again for the reference.
 */
export type LabelPortErrorCode = "rejected" | "not_found" | "already_shipped" | "rate_limited" | "unavailable" | "purchased_unreadable";
export class LabelPortError extends Error {
  readonly code: LabelPortErrorCode;
  /** The provider's id of a label that was paid for, on "purchased_unreadable". */
  readonly labelId?: string;
  constructor(code: LabelPortErrorCode, message: string, options: { labelId?: string } = {}) {
    super(message);
    this.code = code;
    if (options.labelId) this.labelId = options.labelId;
  }
}

export interface LabelPort {
  /** The provider's name, lower case (`shipengine`, `easypost`). */
  readonly provider: string;
  purchaseLabel(request: LabelRequest): Promise<PurchasedLabel>;
  getLabel(labelId: string): Promise<PurchasedLabel | null>;
  voidLabel(labelId: string): Promise<PurchasedLabel>;
}

/** How a request buys its label: from a quoted rate, or directly. */
export type LabelPurchase =
  | { kind: "rate"; rateId: string; shipmentId?: string }
  | { kind: "direct"; details: DirectLabelDetails };

/** The checks every adapter makes before any network I/O, and which way the label is bought. Throws LabelPortError("rejected"). */
export function validateLabelRequest(request: LabelRequest): LabelPurchase {
  const reject: Reject = (message) => { throw new LabelPortError("rejected", message); };
  if (typeof request.reference !== "string" || !request.reference.trim()) reject("a label needs a reference");
  if (request.reference.trim().length > 100) reject("a label reference is at most 100 characters");
  if (request.format !== undefined && !LABEL_FORMATS.includes(request.format)) reject("a label is a pdf, zpl or png");
  if (request.parcel !== undefined) validateParcel(request.parcel, reject);
  validateCustoms(request.customs, reject);
  if (request.rateId?.trim()) return { kind: "rate", rateId: request.rateId.trim(), shipmentId: request.shipmentId?.trim() || undefined };
  const { origin, destination, parcel, carrierCode, serviceCode, customs } = request;
  if (!origin?.countryCode || !destination?.countryCode || !parcel || !carrierCode?.trim() || !serviceCode?.trim()) {
    return reject("a label needs a rate, or the addresses, a parcel and a carrier service");
  }
  return { kind: "direct", details: { origin, destination, parcel, carrierCode: carrierCode.trim(), serviceCode: serviceCode.trim(), customs } };
}

/**
 * A URL from a provider that a person or a printer may open: https only. `testOrigin` admits one plain-http loopback origin, the injected base URL
 * of a local mock provider in tests (see httpTestOrigin); nothing else (javascript:, data:, file:, http elsewhere) is ever passed on.
 */
export function safeProviderUrl(raw: unknown, testOrigin?: string): string | null {
  if (typeof raw !== "string" || !raw) return null;
  const url = URL.parse(raw);
  if (!url || url.username || url.password) return null;
  if (url.protocol === "https:") return url.href;
  return testOrigin && url.protocol === "http:" && url.origin === testOrigin ? url.href : null;
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Checks an adapter's base URL and gives its plain-http origin, for safeProviderUrl: undefined for an https base URL (https is always admitted),
 * the origin for http on a loopback host (a local mock provider in tests). Any other base URL throws: an API key is never sent in plain text, and
 * an http label URL is never admitted, because of a mistyped production base URL.
 */
export function httpTestOrigin(baseUrl: string): string | undefined {
  const url = URL.parse(baseUrl);
  if (!url || url.username || url.password) throw new Error("a provider base URL is an https URL");
  if (url.protocol === "https:") return undefined;
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return url.origin;
  throw new Error("a provider base URL is https; plain http is only for a local mock on a loopback host");
}

/** Provider carrier codes that are another name for a carrier carriers.ts knows. */
const CARRIER_ALIASES: Record<string, string> = { stamps_com: "usps", endicia: "usps", usps_returns: "usps", dhlexpress: "dhl_express", canadapost: "canada_post" };

/**
 * A label's tracking as a fulfilment stores it. A carrier carriers.ts knows gets its company name and its own tracking page; another keeps the
 * provider's carrier name and the provider's tracking page, when that is a safe URL.
 */
export function labelTracking(carrierCode: string | null, carrierName: string | null, number: string | null, providerUrl: string | null): Tracking {
  const code = carrierCode?.toLowerCase().replace(/[^a-z0-9]+/g, "_") ?? "";
  const known = carrierByCompany(CARRIER_ALIASES[code] ?? code) ?? carrierByCompany(carrierName);
  const resolved = resolveTracking(known
    ? { trackingCompany: known.company, trackingNumber: number || null }
    : { trackingCompany: carrierName || carrierCode || null, trackingNumber: number || null, trackingUrl: providerUrl });
  return { company: resolved.trackingCompany, number: resolved.trackingNumber, url: resolved.trackingUrl };
}

/** A provider's message with the credential taken out, short enough for a log line. Providers have been known to echo a key back. */
export function redact(message: string, secret: string): string {
  const clean = secret ? message.split(secret).join("[redacted]") : message;
  return clean.length > 300 ? `${clean.slice(0, 300)}...` : clean;
}
