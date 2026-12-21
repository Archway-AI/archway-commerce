// The shipping rate port: asks a rate provider (ShipEngine, EasyPost, ...) what it costs to send parcels from one address to another, for live
// checkout rates. Nothing outside this file's adapters knows a provider's API.
//
// Contract (src/fulfillment/rate-contract.ts holds the tests every adapter must pass):
//   quoteRates   quotes in the request's currency only (the port does no FX), cheapest first, every amount whole minor units of that currency.
//                A request with no parcels, a parcel that weighs nothing or is measured on only some sides, bad customs, or a currency Commerce
//                does not hold is refused with "rejected" before any network I/O: "rejected" only ever means the request itself is wrong. A
//                provider that refuses a well-formed request (a deactivated carrier account, a changed schema: an unexpected 4xx) is
//                "provider_rejected". A request whose signal aborts, or that outlives the adapter's deadline, fails with "timeout".
//
// Checkout never waits on a provider: quoteRatesWithFallback runs a quote under a deadline and answers with the shop's flat rates when the provider
// is slow, down, rate limited, refuses the request, or has nothing to offer.
import { fractionDigits } from "../format.ts";
import { currency as heldCurrency } from "../money/currencies.ts";
import { minorAsNumber, toMinor } from "../money/money.ts";
import type { MailingAddress } from "../orders/address.ts";

/** One parcel. Weight in whole grams, more than 0; dimensions, when known, in whole millimetres. */
export type Parcel = { weightGrams: number; lengthMm?: number; widthMm?: number; heightMm?: number };

/** One line of a customs declaration. `quantity` units, each weighing `weightGrams` and worth `valueMinor` minor units of `currency`. */
export type CustomsItem = {
  description: string;
  quantity: number;
  /** One unit's weight. */
  weightGrams: number;
  /** One unit's declared value, in minor units of `currency`. */
  valueMinor: number;
  currency: string;
  hsCode?: string;
  /** Two-letter ISO country code. */
  countryOfOrigin?: string;
};

export type RateRequest = {
  origin: MailingAddress;
  destination: MailingAddress;
  parcels: Parcel[];
  /** The currency checkout charges in; quotes in another currency are left out. */
  currency: string;
  /** Provider carrier account ids to ask; the adapter's configured accounts when absent. */
  carrierIds?: string[];
  customs?: CustomsItem[];
  /**
   * The fulfilment's or the return's id, when the quote is made for one: the LabelRequest.reference the rate will be bought under. A provider that
   * ties a quote to its buyer (EasyPost writes it on the quote's shipment) uses it to refuse the rate to any other reference and to find the label
   * again when a retry comes back with a fresh quote.
   */
  reference?: string;
  signal?: AbortSignal;
};

export type RateQuote = {
  /** The port's provider name. */
  provider: string;
  /** The provider's id for this rate, to buy it with LabelPort.purchaseLabel. */
  rateId: string;
  /** The provider's shipment the rate belongs to, when it has one (EasyPost buys a rate on its shipment). */
  shipmentId?: string;
  carrierCode: string;
  carrierName: string;
  serviceCode: string;
  serviceName: string;
  /** The whole price of the rate (postage and the provider's surcharges), in minor units of `currency`. */
  amountMinor: number;
  currency: string;
  estimatedDays: number | null;
  /** The provider's estimated delivery date (ISO 8601), when it gives one. */
  deliveryDate: string | null;
  guaranteed: boolean;
};

/**
 * `rejected`: the request failed local validation, before any I/O (the caller's mistake). `provider_rejected`: the provider refused a well-formed
 * request (an unexpected 4xx: a deactivated carrier account, a schema change). `rate_limited`, `unavailable`, `timeout`: the provider is busy,
 * down or slow.
 */
export type ShippingRatePortErrorCode = "rejected" | "provider_rejected" | "rate_limited" | "unavailable" | "timeout";
export class ShippingRatePortError extends Error {
  readonly code: ShippingRatePortErrorCode;
  constructor(code: ShippingRatePortErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ShippingRatePort {
  /** The provider's name, lower case (`shipengine`, `easypost`). */
  readonly provider: string;
  quoteRates(request: RateRequest): Promise<RateQuote[]>;
}

/**
 * A provider's decimal amount as whole minor units of `currency`, with no float in between: "19.99" USD is 1999, "1000" JPY is 1000. A JSON number
 * is read as the decimal JavaScript prints for it (9.37 is "9.37"). Throws RangeError for a negative amount, one in exponent notation, one with more
 * decimals than Commerce stores for the currency (it is never rounded), one past 2^53 minor units, and a currency Commerce does not hold (KWD and the
 * other three-decimal currencies wait for the ledger; see src/money/currencies.ts).
 */
export function toMinorUnits(decimalAmount: string | number, currency: string): number {
  const text = typeof decimalAmount === "number" ? String(decimalAmount) : decimalAmount.trim();
  const m = /^(\d+)(?:\.(\d*))?$/.exec(text);
  if (!m) throw new RangeError(`not a decimal amount of ${currency}`);
  const fraction = (m[2] ?? "").replace(/0+$/, "");
  if (fraction.length > fractionDigits(currency)) throw new RangeError(`${currency} amounts have ${fractionDigits(currency)} decimals`);
  const minor = minorAsNumber(toMinor(fraction ? `${m[1]}.${fraction}` : m[1], currency));
  if (!Number.isSafeInteger(minor)) throw new RangeError(`amount past the largest ${currency} amount`);
  return minor;
}

const positiveInteger = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** How a validator refuses: it throws the port's own "rejected" error. */
export type Reject = (message: string) => never;

/** A parcel weighs whole grams, more than 0, and is measured on all three sides in whole millimetres or on none. */
export function validateParcel(parcel: Parcel, reject: Reject): void {
  if (!parcel || typeof parcel !== "object") reject("a parcel needs a weight");
  if (!positiveInteger(parcel.weightGrams)) reject("a parcel weighs a whole number of grams, more than 0");
  const sides = [parcel.lengthMm, parcel.widthMm, parcel.heightMm];
  if (sides.some((side) => side !== undefined) && !sides.every(positiveInteger)) reject("a parcel is measured on all three sides in whole millimetres, more than 0, or on none");
}

/** A customs declaration: every line described, counted and weighed in whole units, and valued in whole minor units of a currency Commerce holds. */
export function validateCustoms(items: CustomsItem[] | undefined, reject: Reject): void {
  if (items === undefined) return;
  if (!Array.isArray(items)) reject("customs is a list of items");
  for (const item of items) {
    if (!item || typeof item !== "object") reject("a customs item needs a description");
    if (typeof item.description !== "string" || !item.description.trim()) reject("a customs item needs a description");
    if (!positiveInteger(item.quantity) || !positiveInteger(item.weightGrams)) reject("a customs item has a whole quantity and weight, more than 0");
    if (typeof item.valueMinor !== "number" || !Number.isSafeInteger(item.valueMinor) || item.valueMinor < 0) reject("a customs item's value is whole minor units, 0 or more");
    validateCurrency(item.currency, reject);
  }
}

/** A three-letter upper case ISO code of a currency Commerce holds (KWD and the other three-decimal currencies wait for the ledger). */
export function validateCurrency(code: unknown, reject: Reject): void {
  if (typeof code !== "string" || !/^[A-Z]{3}$/.test(code)) reject("a currency is a three-letter upper case ISO code");
  try { heldCurrency(code as string); } catch { reject(`${String(code)} is not a currency Commerce holds`); }
}

/** The checks every adapter makes before any network I/O. Throws ShippingRatePortError("rejected"). */
export function validateRateRequest(request: RateRequest): void {
  const reject: Reject = (message) => { throw new ShippingRatePortError("rejected", message); };
  if (!request.origin?.countryCode) reject("the origin needs a country");
  if (!request.destination?.countryCode) reject("the destination needs a country");
  if (!Array.isArray(request.parcels) || request.parcels.length === 0) reject("a rate needs at least one parcel");
  for (const parcel of request.parcels) validateParcel(parcel, reject);
  validateCurrency(request.currency, reject);
  validateCustoms(request.customs, reject);
  if (request.reference !== undefined && (typeof request.reference !== "string" || !request.reference.trim() || request.reference.trim().length > 100)) {
    reject("a quote's reference is 1 to 100 characters");
  }
}

/** Quotes in `currency`, cheapest first; ties by speed, then by name, so the order is the same every time. */
export function sortQuotes(quotes: RateQuote[], currency: string): RateQuote[] {
  const days = (q: RateQuote) => q.estimatedDays ?? Number.MAX_SAFE_INTEGER;
  return quotes.filter((q) => q.currency === currency).sort((a, b) =>
    a.amountMinor < b.amountMinor ? -1 : a.amountMinor > b.amountMinor ? 1
      : days(a) !== days(b) ? days(a) - days(b)
      : `${a.carrierCode}/${a.serviceCode}`.localeCompare(`${b.carrierCode}/${b.serviceCode}`));
}

export type FallbackReason = "timeout" | "unavailable" | "rate_limited" | "provider_rejected" | "no_rates";
export type QuoteOutcome = { quotes: RateQuote[]; fellBack: false } | { quotes: RateQuote[]; fellBack: true; reason: FallbackReason };

const isAbort = (e: unknown) => e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError");

/**
 * Live rates within `timeoutMs`, else `fallback` (the shop's configured flat rates): checkout never waits on a provider. A provider that is slow,
 * down, rate limited, refuses the request ("provider_rejected": a deactivated carrier account must not break checkout), answers with something
 * the adapter cannot read, or has no rate for the parcel gives the fallback. A request that fails local validation ("rejected") is the caller's
 * mistake and is thrown, and so is anything that is not a port error or an abort: a bug in an adapter surfaces, it is never hidden behind flat rates.
 */
export async function quoteRatesWithFallback(port: ShippingRatePort, req: RateRequest, fallback: RateQuote[], timeoutMs = 1500): Promise<QuoteOutcome> {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("the rate deadline is a number of milliseconds, more than 0");
  const deadline = new AbortController();
  const signal = req.signal ? AbortSignal.any([req.signal, deadline.signal]) : deadline.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expired = new Promise<"expired">((resolve) => { timer = setTimeout(() => { deadline.abort(); resolve("expired"); }, timeoutMs); });
    const quoting = port.quoteRates({ ...req, signal });
    quoting.catch(() => {}); // a quote that loses the race may still fail later; nobody is waiting for it
    const result = await Promise.race([quoting, expired]);
    if (result === "expired") return { quotes: fallback, fellBack: true, reason: "timeout" };
    return result.length ? { quotes: result, fellBack: false } : { quotes: fallback, fellBack: true, reason: "no_rates" };
  } catch (e) {
    if (e instanceof ShippingRatePortError) {
      if (e.code === "rejected") throw e;
      return { quotes: fallback, fellBack: true, reason: e.code };
    }
    if (isAbort(e)) return { quotes: fallback, fellBack: true, reason: "timeout" };
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
