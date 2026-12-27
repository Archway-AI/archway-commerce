// Static shipping rates across shipping profiles (db/0831, src/fulfillment/profiles.ts) and the delivery groups they make (db/0893). The engine
// (crates/pricing) knows one set of zones; this turns the shop's zones and the cart's profiles into the zones the engine is given, so the engine
// and its wire stay as they are.
//
//   No zone has a profile and no cart product is in one   the shipping is passed through untouched (every shop before profiles).
//   The cart's shipped products are all in one profile    the engine gets that profile's zones only, and every rate they have. The general profile
//                                                         with no zones of its own keeps the shop's flat fallback rate, as a shop with no zones
//                                                         always has; a custom profile with no zone does not ship anywhere.
//   Two or more profiles                                  one delivery group per profile. Each group's shipped lines are priced alone against its
//                                                         zones (the engine, with no discounts: a rate's weight and subtotal bounds read that
//                                                         group's own lines at their prices before discounts), and the group keeps every rate it
//                                                         gets. The shopper picks one rate per group (`selection`, group key -> rate id); a group
//                                                         with no valid pick takes its cheapest. The engine is given one zone with one flat rate,
//                                                         the picks added up, so shipping discounts and tax apply to the shipping as a whole. A
//                                                         group with no rate for the destination makes the cart uncovered (pickup is still offered).
import { sumMinor } from "../money/money.ts";
import { priceRequest } from "../pricing/engine.ts";
import type { EngineLine, EngineRequest, EngineResponse, EngineZone } from "../pricing/engine.ts";
import type { DeliverySelection } from "../db/schema.ts";

type Shipping = NonNullable<EngineRequest["shipping"]>;
type RateKind = EngineResponse["shipping"]["options"][number]["kind"];
const GENERAL = "";
/** The group key of the general profile's lines (a custom profile's group key is its id). */
export const GENERAL_GROUP = "general";
export const PROFILES_ZONE_ID = "profiles";
/** A zone no destination matches: with it the engine offers no shipped rate (only pickup), and says the cart is not covered. */
const NOWHERE: EngineZone = { id: "profiles:uncovered", name: "Not covered", position: 0, countries: [], regions: [], rates: [] };

export type DeliveryOption = { id: string; title: string; kind: RateKind; amountMinor: bigint };
/** One shipment of a cart: the lines of one shipping profile, every rate that profile offers the destination, and the rate picked. */
export type DeliveryGroup = { key: string; profileId: string | null; lineIds: string[]; options: DeliveryOption[]; selectedId: string };

const ships = (line: EngineLine) => line.requiresShipping !== false;
const keyOf = (profiles: Record<string, string> | undefined, line: EngineLine) => (line.productId && profiles?.[line.productId]) || GENERAL;
const regionKey = (country: string, region: string) => (region.includes("-") ? region.toUpperCase() : `${country}-${region}`.toUpperCase());
const cheapest = (options: DeliveryOption[]) => options.reduce((low, o) => (o.amountMinor < low.amountMinor ? o : low), options[0]);

/** The engine's shipping without the fields only this file reads. */
function plain(shipping: Shipping, zones: EngineZone[] | undefined): Shipping {
  const { productProfiles: _p, zones: _z, ...rest } = shipping;
  return { ...rest, ...(zones ? { zones: zones.map(({ profileId: _id, ...z }) => z) } : {}) };
}

export function combinedDeliveryTitle(groups: readonly DeliveryGroup[]): string {
  const titles = groups.map(g => g.options.find(o => o.id === g.selectedId)!.title.trim());
  return titles.every(title => title.toLowerCase() === titles[0].toLowerCase()) ? titles[0] : titles.join(" + ");
}

/** The combined rate keeps its identity when a customization changes its display name. */
function combined(country: string, region: string | null | undefined, groups: DeliveryGroup[], regional: boolean): EngineZone {
  const picks = groups.map((g) => g.options.find((o) => o.id === g.selectedId)!);
  return {
    id: PROFILES_ZONE_ID, name: "Shipping profiles", position: 0, countries: [country], regions: regional && region ? [regionKey(country, region)] : [],
    rates: [{
      id: `${PROFILES_ZONE_ID}:${picks.map((o) => o.id).join("+")}`, name: combinedDeliveryTitle(groups), kind: "flat", position: 0,
      amountMinor: sumMinor(picks.map((o) => o.amountMinor)),
    }],
  };
}

/**
 * The shipping the engine is given for this cart, and its delivery groups when it ships in two or more (see the top of the file). `request` is the
 * cart's whole engine request; only its lines, destination, currency and time are read.
 */
export function resolveDeliveryGroups(
  request: Pick<EngineRequest, "lines" | "destination" | "currency" | "now">, shipping: EngineRequest["shipping"], selection: DeliverySelection | null = null,
): { shipping: EngineRequest["shipping"]; groups?: DeliveryGroup[] } {
  if (!shipping) return { shipping };
  const zones = shipping.zones;
  const profiles = shipping.productProfiles;
  const profiled = Boolean(zones?.some((z) => z.profileId)) || Boolean(profiles && Object.keys(profiles).length);
  if (!profiled) return { shipping: shipping.productProfiles !== undefined ? plain(shipping, zones) : shipping };
  const zonesOf = (key: string) => (zones ?? []).filter((z) => (z.profileId ?? GENERAL) === key);
  const keys = [...new Set(request.lines.filter(ships).map((l) => keyOf(profiles, l)))].sort();
  if (keys.length <= 1) {
    const key = keys[0] ?? GENERAL;
    const own = zonesOf(key);
    return { shipping: plain(shipping, key !== GENERAL && !own.length ? [NOWHERE] : own) };
  }
  const uncovered = { shipping: plain(shipping, [NOWHERE]) };
  const country = request.destination?.country?.toUpperCase();
  if (!country) return uncovered;
  const groups: DeliveryGroup[] = [];
  const pickedZones: (EngineZone | undefined)[] = [];
  for (const key of keys) {
    const own = zonesOf(key);
    if (key !== GENERAL && !own.length) return uncovered;
    const lines = request.lines.filter((l) => ships(l) && keyOf(profiles, l) === key);
    const alone = priceRequest({ currency: request.currency, now: request.now, lines, destination: request.destination, shipping: plain({ ...shipping, pickup: [] }, own) });
    const options = alone.shipping.options.filter((o) => o.kind !== "pickup").map(({ id, title, kind, amountMinor }) => ({ id, title, kind, amountMinor }));
    if (!alone.shipping.covered || !options.length) return uncovered;
    const groupKey = key === GENERAL ? GENERAL_GROUP : key;
    const picked = options.find((o) => o.id === selection?.[groupKey]) ?? cheapest(options);
    groups.push({ key: groupKey, profileId: key === GENERAL ? null : key, lineIds: lines.map((l) => l.id), options, selectedId: picked.id });
    pickedZones.push(own.find((z) => z.rates.some((r) => r.id === picked.id)));
  }
  // The combined rate is priced for the destination's country, and its region when every picked rate's zone was a region's.
  const regional = pickedZones.every((z) => z?.regions?.length);
  const zone = combined(country, request.destination?.region, groups, regional);
  const rated = plain(shipping, [zone]);
  // A profile pick means the buyer chose shipment over a cheaper local alternative.
  if (!rated.selectedId && groups.some(g => selection?.[g.key] === g.selectedId)) rated.selectedId = zone.rates[0].id;
  // The order stores a single shipment per sellable line. If the same bundle
  // needs two profiles, charge both rates together as one shipping option.
  const ids = groups.flatMap(g => g.lineIds);
  return new Set(ids).size < ids.length ? { shipping: rated } : { shipping: rated, groups };
}
