// Static shipping rates across shipping profiles (db/0831, src/fulfillment/profiles.ts). The engine (crates/pricing) knows one set of zones; this
// turns the shop's zones and the cart's profiles into the zones the engine is given, so the engine and its wire stay as they are.
//
//   No zone has a profile and no cart product is in one   the shipping is passed through untouched (every shop before profiles).
//   The cart's shipped products are all in one profile    the engine gets that profile's zones only. The general profile with no zones of its own
//                                                         keeps the shop's flat fallback rate, as a shop with no zones always has; a custom profile
//                                                         with no zone does not ship anywhere.
//   Two or more profiles                                  each profile's shipped lines are priced alone against its zones (the engine, with no
//                                                         discounts: a rate's weight and subtotal bounds read that profile's own lines at their
//                                                         prices before discounts). The answers are added together into one zone of flat rates for
//                                                         the destination: a rate name every profile offers is one option, the sum of each
//                                                         profile's rate of that name; when no name is shared, one "Shipping" option, the sum of each
//                                                         profile's cheapest. A profile with no rate for the destination makes the cart uncovered
//                                                         (pickup is still offered). Shipping discounts apply to the summed option.
import { sumMinor } from "../money/money.ts";
import { priceRequest } from "../pricing/engine.ts";
import type { EngineLine, EngineRate, EngineRequest, EngineZone } from "../pricing/engine.ts";

type Shipping = NonNullable<EngineRequest["shipping"]>;
const GENERAL = "";
export const PROFILES_ZONE_ID = "profiles";
/** A zone no destination matches: with it the engine offers no shipped rate (only pickup), and says the cart is not covered. */
const NOWHERE: EngineZone = { id: "profiles:uncovered", name: "Not covered", position: 0, countries: [], regions: [], rates: [] };

const ships = (line: EngineLine) => line.requiresShipping !== false;
const keyOf = (profiles: Record<string, string> | undefined, line: EngineLine) => (line.productId && profiles?.[line.productId]) || GENERAL;
const regionKey = (country: string, region: string) => (region.includes("-") ? region.toUpperCase() : `${country}-${region}`.toUpperCase());

/** The engine's shipping without the fields only this file reads. */
function plain(shipping: Shipping, zones: EngineZone[] | undefined): Shipping {
  const { productProfiles: _p, zones: _z, ...rest } = shipping;
  return { ...rest, ...(zones ? { zones: zones.map(({ profileId: _id, ...z }) => z) } : {}) };
}

/**
 * The shipping the engine is given for this cart (see the top of the file). `request` is the cart's whole engine request; only its lines,
 * destination, currency and time are read.
 */
export function resolveProfiles(request: Pick<EngineRequest, "lines" | "destination" | "currency" | "now">, shipping: EngineRequest["shipping"]): EngineRequest["shipping"] {
  if (!shipping) return shipping;
  const zones = shipping.zones;
  const profiles = shipping.productProfiles;
  const profiled = Boolean(zones?.some((z) => z.profileId)) || Boolean(profiles && Object.keys(profiles).length);
  if (!profiled) return shipping.productProfiles !== undefined ? plain(shipping, zones) : shipping;
  const zonesOf = (key: string) => (zones ?? []).filter((z) => (z.profileId ?? GENERAL) === key);
  const keys = [...new Set(request.lines.filter(ships).map((l) => keyOf(profiles, l)))].sort();
  if (keys.length <= 1) {
    const key = keys[0] ?? GENERAL;
    const own = zonesOf(key);
    return plain(shipping, key !== GENERAL && !own.length ? [NOWHERE] : own);
  }
  const country = request.destination?.country?.toUpperCase();
  if (!country) return plain(shipping, [NOWHERE]);
  const answers: { options: { id: string; title: string; amountMinor: bigint }[]; zone: EngineZone | undefined }[] = [];
  for (const key of keys) {
    const own = zonesOf(key);
    if (key !== GENERAL && !own.length) return plain(shipping, [NOWHERE]);
    const alone = priceRequest({
      currency: request.currency, now: request.now, lines: request.lines.filter((l) => ships(l) && keyOf(profiles, l) === key),
      destination: request.destination, shipping: plain({ ...shipping, pickup: [] }, own),
    });
    const options = alone.shipping.options.filter((o) => o.kind !== "pickup");
    if (!alone.shipping.covered || !options.length) return plain(shipping, [NOWHERE]);
    answers.push({ options, zone: own.find((z) => z.rates.some((r) => r.id === options[0].id)) });
  }
  const named = (title: string) => title.trim().toLowerCase();
  const shared = answers[0].options.filter((o) => answers.every((a) => a.options.some((p) => named(p.title) === named(o.title))));
  const rates: EngineRate[] = shared.length
    ? shared.map((o, position) => ({
      id: `${PROFILES_ZONE_ID}:${named(o.title)}`, name: o.title, kind: "flat", position,
      amountMinor: sumMinor(answers.map((a) => a.options.find((p) => named(p.title) === named(o.title))!.amountMinor)),
    }))
    : [{
      id: `${PROFILES_ZONE_ID}:shipping`, name: "Shipping", kind: "flat", position: 0,
      amountMinor: sumMinor(answers.map((a) => a.options.reduce((low, o) => (o.amountMinor < low ? o.amountMinor : low), a.options[0].amountMinor))),
    }];
  // The summed rates were priced for the destination's country, and its region when every profile's zone was a region's.
  const region = request.destination?.region;
  const regional = Boolean(region) && answers.every((a) => a.zone?.regions?.length);
  const combined: EngineZone = { id: PROFILES_ZONE_ID, name: "Shipping profiles", position: 0, countries: [country], regions: regional ? [regionKey(country, region!)] : [], rates };
  return plain(shipping, [combined]);
}
