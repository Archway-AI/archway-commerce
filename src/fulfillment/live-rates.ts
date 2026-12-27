// Live carrier rates at checkout. When a shop sets shipping.rateProvider (shipengine or easypost) and that provider's sealed API key, checkout asks
// the provider what the cart's parcel costs to the buyer's address and offers those rates instead of the shop's own zones. It never waits on the
// provider: quoteRatesWithFallback (rate-port.ts) gives up after shipping.liveRateTimeoutMs (1500 ms by default, 200..3000), and a provider that is
// slow, down, rate limited, refuses the request or has no rate leaves checkout on the shop's own zones and rates, with a warning in the log (the shop,
// the reason and the provider; never a key).
//
// The provider is asked with no transaction open: src/checkout/live-quote.ts reads what it needs in single statements, asks, and hands the answer
// to the checkout's transaction, which uses it only while the cart is still the one quoted. No connection or row lock waits on a carrier.
//
// Nothing here runs for a shop whose rateProvider is none (the default): checkout reads no row and calls no one for it (liveCheckoutShipping returns
// before its one statement).
//
// Packing (buildCheckoutParcels): one parcel holds every physical unit, since EasyPost quotes one parcel per shipment.
//   weight      the units' weights (variant weight_grams, 0 when unset) and the default package's empty weight; at least 1 gram.
//   size        every physical line measured on all three sides: the units stacked (longest side and middle side the largest of any unit, the
//               short sides added up); else the default package's inside size; else none. A parcel is measured on all three sides or none.
//   customs     only when the origin and destination countries differ: one item per physical line, with its title, quantity, unit weight (at least
//               1 gram), the unit price the cart is priced at as declared value, and the variant's hs_code and country_of_origin when set.
import { sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import type { EngineRate, EngineZone } from "../pricing/engine.ts";
import { minorAsNumber } from "../money/money.ts";
import { mailingAddress } from "../orders/address.ts";
import type { MailingAddress } from "../orders/address.ts";
import { logger } from "../ops/log.ts";
import { liveRateTimeoutMs } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { quoteRatesWithFallback } from "./rate-port.ts";
import type { CustomsItem, FallbackReason, Parcel, RateQuote, RateRequest, ShippingRatePort } from "./rate-port.ts";
import { ratePortFromSettings } from "./shop-ports.ts";
import type { RateOptions } from "./shop-ports.ts";

/** One cart line as packing reads it. `unitMinor` is what one unit sells for, in `currency`. */
export type PackLine = {
  title: string;
  quantity: number;
  unitMinor: bigint | number;
  requiresShipping: boolean;
  weightGrams: number | null;
  lengthMm?: number | null;
  widthMm?: number | null;
  heightMm?: number | null;
  hsCode?: string | null;
  countryHsCodes?: Record<string, string>;
  countryOfOrigin?: string | null;
};
export type PackageSize = { lengthMm: number; widthMm: number; heightMm: number; emptyWeightGrams: number };
export type Packed = { parcels: Parcel[]; customs?: CustomsItem[] };

const measured = (l: PackLine) => [l.lengthMm, l.widthMm, l.heightMm].every((s) => typeof s === "number" && Number.isSafeInteger(s) && s > 0);
const wholeGrams = (g: number | null | undefined) => (typeof g === "number" && Number.isFinite(g) && g > 0 ? Math.round(g) : 0);

/**
 * The cart's physical lines as one parcel, and a customs declaration when `route` crosses a border. Null when nothing in the cart ships. The parcel
 * always passes validateParcel (weight at least 1 gram; all three sides or none) and the customs validateCustoms.
 */
export function buildCheckoutParcels(lines: readonly PackLine[], defaultPackage: PackageSize | null, currency: string, route?: { origin: MailingAddress; destination: MailingAddress }): Packed | null {
  const physical = lines.filter((l) => l.requiresShipping && l.quantity > 0);
  if (!physical.length) return null;
  let grams = wholeGrams(defaultPackage?.emptyWeightGrams);
  for (const line of physical) grams += wholeGrams(line.weightGrams) * line.quantity;
  const parcel: Parcel = { weightGrams: Math.max(1, grams) };
  if (physical.every(measured)) {
    let long = 0, middle = 0, short = 0;
    for (const line of physical) {
      const [a, b, c] = [line.lengthMm!, line.widthMm!, line.heightMm!].sort((x, y) => y - x);
      long = Math.max(long, a);
      middle = Math.max(middle, b);
      short += c * line.quantity;
    }
    Object.assign(parcel, { lengthMm: long, widthMm: middle, heightMm: short });
  } else if (defaultPackage) {
    Object.assign(parcel, { lengthMm: defaultPackage.lengthMm, widthMm: defaultPackage.widthMm, heightMm: defaultPackage.heightMm });
  }
  const packed: Packed = { parcels: [parcel] };
  const from = route?.origin.countryCode?.toUpperCase(), to = route?.destination.countryCode?.toUpperCase();
  if (from && to && from !== to) {
    packed.customs = physical.map((line) => {
      const hsCode = line.countryHsCodes?.[to] ?? line.hsCode;
      return {
        description: (line.title.trim() || "Merchandise").slice(0, 100),
        quantity: line.quantity,
        weightGrams: Math.max(1, wholeGrams(line.weightGrams)),
        // The unit as priced before discounts, in the cart's currency.
        valueMinor: typeof line.unitMinor === "bigint" ? minorAsNumber(line.unitMinor) : line.unitMinor,
        currency,
        ...(hsCode ? { hsCode } : {}),
        ...(line.countryOfOrigin ? { countryOfOrigin: line.countryOfOrigin } : {}),
      };
    });
  }
  return packed;
}

export type LiveOutcome = { live: true; quotes: RateQuote[] } | { live: false; reason: FallbackReason | "rejected" | "error" };

/**
 * Live rates within `timeoutMs`, else the shop's own: it never throws. A provider that is slow, down, rate limited, refuses the request or has no
 * rate, a request the port refuses as malformed, and a bug in an adapter all leave checkout on its static rates, logged as a warning with the shop,
 * the reason and the provider. The provider's key is never in the log.
 */
export async function quoteLiveCheckoutRates(port: ShippingRatePort, req: RateRequest, opts: { orgId: string; timeoutMs?: number }): Promise<LiveOutcome> {
  const timeoutMs = opts.timeoutMs ?? 1500;
  try {
    const outcome = await quoteRatesWithFallback(port, req, [], timeoutMs);
    if (!outcome.fellBack) return { live: true, quotes: outcome.quotes };
    logger.warn("shipping.live_rates_fallback", { orgId: opts.orgId, provider: port.provider, reason: outcome.reason, timeoutMs });
    return { live: false, reason: outcome.reason };
  } catch (e) {
    const reason = (e as { code?: string }).code === "rejected" ? "rejected" : "error";
    logger.warn("shipping.live_rates_fallback", { orgId: opts.orgId, provider: port.provider, reason, timeoutMs });
    return { live: false, reason };
  }
}

/** The most live rates checkout offers (Stripe's form shows five). */
export const MAX_LIVE_OPTIONS = 5;
export const LIVE_ZONE_ID = "live";

/** Live quotes as a zone of flat rates the engine prices like any other, covering the destination's country only. */
export function liveZone(quotes: readonly RateQuote[], country: string): EngineZone {
  const rates: EngineRate[] = quotes.slice(0, MAX_LIVE_OPTIONS).map((q, i) => ({
    id: `live:${q.provider}:${q.rateId}`, carrierName: q.carrierName, name: `${q.carrierName} ${q.serviceName}`.trim().slice(0, 120), kind: "flat", amountMinor: BigInt(q.amountMinor), position: i,
  }));
  return { id: LIVE_ZONE_ID, name: "Live carrier rates", position: 0, countries: [country.toUpperCase()], regions: [], rates };
}

/** A cart line; `unitMinor`, when given, is what one unit is priced at (in the customs currency), else the variant's list price is declared. */
export type CheckoutCartLine = { variantId: string; quantity: number; unitMinor?: bigint };
export type CheckoutVariant = { id: string; title: string; product: { title: string }; requiresShipping: boolean; weightGrams: number; priceMinor: string };

/**
 * What checkout needs for live rates, in one statement: the shop's origin (its default location's address, else the shop's own), its default package,
 * and the measurements and customs facts of the cart's variants.
 */
async function readLiveFacts(db: Queryable, orgId: string, variantIds: string[]) {
  const [row] = (await db.execute<{ origin: Record<string, string | null> | null; shop: Record<string, string | null> | null; pkg: PackageSize | null; dims: { id: string; lengthMm: number | null; widthMm: number | null; heightMm: number | null; hsCode: string | null; countryHsCodes: Record<string, string>; countryOfOrigin: string | null }[] | null }>(sql`select
    (select address from base.cm__locations where org_id = ${orgId} and active order by is_default desc, id limit 1) as origin,
    (select address from base.cm__shops where org_id = ${orgId}) as shop,
    (select json_build_object('lengthMm', length_mm, 'widthMm', width_mm, 'heightMm', height_mm, 'emptyWeightGrams', empty_weight_grams)
      from base.cm__packages where org_id = ${orgId} and is_default) as pkg,
    (select json_agg(json_build_object('id', id, 'lengthMm', length_mm, 'widthMm', width_mm, 'heightMm', height_mm, 'hsCode', hs_code, 'countryHsCodes', country_hs_codes, 'countryOfOrigin', country_of_origin))
      from base.cm__variants where org_id = ${orgId} and id = any(${sql.param(variantIds)}::uuid[])) as dims`)).rows;
  return row;
}

/**
 * Live rates for a checkout, as a shipping zone to price instead of the shop's own, or null to keep the shop's own. Null, with no statement and no
 * call, when the shop has no live-rate provider (rateProvider none or unset, or no key), when nothing ships, or when the cart has no delivery address
 * yet (the provider needs a destination). Never call it inside a transaction: it waits on the provider (src/checkout/live-quote.ts).
 * `currency` is the one the provider quotes in (the shop's: the market's rate converts the zone like any other); customs values are in
 * `customsCurrency`, the cart's.
 */
export async function liveCheckoutShipping(
  db: Queryable, orgId: string, settings: ShopSettings | null, opts: RateOptions | undefined,
  cart: { deliveryAddress: Record<string, unknown> | null },
  lines: readonly CheckoutCartLine[], variantById: ReadonlyMap<string, CheckoutVariant>, currency: string, customsCurrency = currency,
): Promise<EngineZone | null> {
  const port = settings && ratePortFromSettings(settings, opts);
  if (!port) return null;
  const destination = mailingAddress(cart.deliveryAddress as Parameters<typeof mailingAddress>[0]);
  if (!destination?.countryCode) return null;
  const shipped = lines.filter((l) => variantById.get(l.variantId)?.requiresShipping);
  if (!shipped.length) return null;
  const facts = await readLiveFacts(db, orgId, [...new Set(shipped.map((l) => l.variantId))]);
  const origin = mailingAddress(facts?.origin ?? facts?.shop ?? null);
  if (!origin?.countryCode) {
    logger.warn("shipping.live_rates_fallback", { orgId, provider: port.provider, reason: "no_origin" });
    return null;
  }
  const dims = new Map((facts?.dims ?? []).map((d) => [d.id, d]));
  const packLines: PackLine[] = shipped.map((l) => {
    const v = variantById.get(l.variantId)!;
    const d = dims.get(l.variantId);
    return {
      title: [v.product.title, v.title === "Default Title" ? "" : v.title].filter(Boolean).join(" - "), quantity: l.quantity, unitMinor: l.unitMinor ?? BigInt(v.priceMinor),
      requiresShipping: true, weightGrams: v.weightGrams, lengthMm: d?.lengthMm, widthMm: d?.widthMm, heightMm: d?.heightMm, hsCode: d?.hsCode, countryHsCodes: d?.countryHsCodes, countryOfOrigin: d?.countryOfOrigin,
    };
  });
  const packed = buildCheckoutParcels(packLines, facts?.pkg ?? null, customsCurrency, { origin, destination });
  if (!packed) return null;
  const outcome = await quoteLiveCheckoutRates(port, { origin, destination, currency, ...packed }, { orgId, timeoutMs: liveRateTimeoutMs(settings!.shipping.liveRateTimeoutMs) });
  return outcome.live ? liveZone(outcome.quotes, destination.countryCode) : null;
}
