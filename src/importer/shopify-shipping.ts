import { weightToGrams } from "../admin-graphql/gids.ts";
import type { ProfileRate, ProfileZone } from "../store-profile/profile.ts";
import { parseMinor } from "./model.ts";

export type Page<T> = { nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor?: string | null } };
type Money = { amount: string; currencyCode: string };
type Condition = {
  field: string;
  operator: string;
  conditionCriteria: ({ __typename: "MoneyV2" } & Money) | { __typename: "Weight"; unit: string; value: number };
};
type Method = {
  name: string; active: boolean;
  rateProvider: { __typename: string; price?: Money };
  methodConditions: Condition[];
};
type Country = { code: { countryCode: string | null; restOfWorld: boolean }; provinces: { code: string }[] };
type Zone = { zone: { name: string; countries: Country[] }; methodDefinitions: Page<Method> };
/** A delivery profile. `name` and `profileItems` (the products in a custom profile) are read since SHIPPING-S3B1; older fixtures omit them. */
export type Delivery = {
  default: boolean; name?: string | null;
  profileItems?: Page<{ product: { handle: string | null } | null }>;
  profileLocationGroups: { locationGroupZones: Page<Zone> }[];
};

/** A custom (non-default) Shopify delivery profile as a Commerce shipping profile to review: its name, its products by handle, and its zones. */
export type ImportedShippingProfile = { name: string; productHandles: string[]; zones: ProfileZone[] };

// With 100 products and 10 zones, 14 methods keeps the request under 1,000 points.
// Refuse truncated zones so partial conditions never become a broader offer.
export const DELIVERY = `query ProfileDelivery($cursor: String) {
  deliveryProfiles(first: 1, after: $cursor) {
    nodes { default name
      profileItems(first: 100) { nodes { product { handle } } pageInfo { hasNextPage } }
      profileLocationGroups { locationGroupZones(first: 10) {
      nodes {
        zone { name countries { code { countryCode restOfWorld } provinces { code } } }
        methodDefinitions(first: 14) {
          nodes {
            name active
            rateProvider { __typename ... on DeliveryRateDefinition { price { amount currencyCode } } }
            methodConditions {
              field operator
              conditionCriteria { __typename ... on MoneyV2 { amount currencyCode } ... on Weight { value unit } }
            }
          }
          pageInfo { hasNextPage }
        }
      }
      pageInfo { hasNextPage }
    } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

function amountOf(money: Money, currency: string): number | null {
  if (money.currencyCode !== currency || !/^\d+(?:\.\d+)?$/.test(money.amount)) return null;
  try {
    return parseMinor(money.amount, currency);
  } catch {
    return null;
  }
}

function shippingRate(method: Method, currency: string): ProfileRate | null {
  const { name, active, rateProvider, methodConditions } = method;
  if (!name.trim() || rateProvider.__typename !== "DeliveryRateDefinition" || !rateProvider.price) return null;
  const amount = amountOf(rateProvider.price, currency);
  if (amount === null) return null;
  const rate: ProfileRate = {
    name: name.trim(), active, amountMinor: String(amount), kind: "flat", freeOverMinor: null,
    minSubtotalMinor: null, maxSubtotalMinor: null, minWeightGrams: null, maxWeightGrams: null,
  };
  let min: number | undefined;
  let max: number | undefined;
  for (const { field, operator, conditionCriteria: criteria } of methodConditions) {
    const lower = operator === "GREATER_THAN_OR_EQUAL_TO";
    if (!lower && operator !== "LESS_THAN_OR_EQUAL_TO") return null;
    let bound: number;
    if (field === "TOTAL_PRICE" && criteria.__typename === "MoneyV2" && rate.kind !== "weight") {
      const value = amountOf(criteria, currency);
      if (value === null) return null;
      bound = value;
      rate.kind = "price";
      rate[lower ? "minSubtotalMinor" : "maxSubtotalMinor"] = String(bound);
    } else if (field === "TOTAL_WEIGHT" && criteria.__typename === "Weight" && rate.kind !== "price") {
      if (!["GRAMS", "KILOGRAMS", "POUNDS", "OUNCES"].includes(criteria.unit)) return null;
      bound = weightToGrams(criteria.value, criteria.unit);
      if (!Number.isInteger(bound) || bound < 0 || bound > 2_147_483_647) return null;
      rate.kind = "weight";
      rate[lower ? "minWeightGrams" : "maxWeightGrams"] = bound;
    } else return null;
    if (lower ? min !== undefined : max !== undefined) return null;
    if (lower) min = bound;
    else max = bound;
  }
  return min !== undefined && max !== undefined && min > max ? null : rate;
}

/**
 * The zones of one profile with a single location group, or null when the profile's zones were cut short (more than the preview reads). Rates and
 * zones that cannot be mapped exactly are skipped with a reason; a duplicate zone or rate name is reported in `duplicates`.
 */
function profileZones(profile: Delivery, currency: string, skipped: Set<string>, duplicates: Set<string>): ProfileZone[] | null {
  const { locationGroupZones } = profile.profileLocationGroups[0];
  if (locationGroupZones.pageInfo.hasNextPage) {
    skipped.add("Shipping profile has more zones than the preview can read");
    return null;
  }
  const zones = new Map<string, ProfileZone>();
  for (const { zone, methodDefinitions } of locationGroupZones.nodes) {
    const name = zone.name.trim();
    if (zones.has(name)) duplicates.add(name);
    const countries = zone.countries.map((c) => c.code.countryCode ?? "");
    const regions = zone.countries.flatMap((c) => c.provinces.map((p) => `${c.code.countryCode}-${p.code}`));
    if (!name || !countries.length || countries.some((code) => !/^[A-Z]{2}$/.test(code)) ||
        zone.countries.some((c) => c.code.restOfWorld) || regions.some((code) => !/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(code)) ||
        methodDefinitions.pageInfo.hasNextPage) {
      skipped.add("Incomplete or unsupported shipping zones need review");
      continue;
    }
    const rates: ProfileRate[] = [];
    const names = new Set<string>();
    for (const method of methodDefinitions.nodes) {
      const rate = shippingRate(method, currency);
      if (rate && !names.has(rate.name)) rates.push(rate);
      else if (rate) duplicates.add(name);
      else skipped.add("Carrier, currency or conditional shipping rates need review");
      if (rate) names.add(rate.name);
    }
    if (rates.length) zones.set(name, { name, countries, regions, rates });
  }
  return [...zones.values()];
}

/** A custom profile this importer can map: one location group, a name, and every product read (none cut off by the page). */
const mappableCustom = (profile: Delivery) => !profile.default && profile.profileLocationGroups.length === 1 && Boolean(profile.name?.trim())
  && Boolean(profile.profileItems) && !profile.profileItems!.pageInfo.hasNextPage;

/**
 * The general (default) profile's zones. `custom` says what happens to a custom profile: "review" (the default, as before) skips it with a reason;
 * "mapped" leaves out, without a reason, a custom profile shippingProfiles maps (and still skips the rest with one).
 */
export function shippingZones(profiles: Delivery[], currency: string, skipped: Set<string>, custom: "review" | "mapped" = "review"): ProfileZone[] {
  const zones = new Map<string, ProfileZone>();
  const duplicates = new Set<string>();
  for (const profile of profiles) {
    if (!profile.default || profile.profileLocationGroups.length !== 1) {
      if (!(custom === "mapped" && mappableCustom(profile))) skipped.add("Product-specific or multi-location shipping profiles need review");
      continue;
    }
    for (const zone of profileZones(profile, currency, skipped, duplicates) ?? []) {
      if (zones.has(zone.name)) duplicates.add(zone.name);
      zones.set(zone.name, zone);
    }
  }
  if (duplicates.size) skipped.add("Duplicate zone or shipping method names need review");
  return [...zones.values()].filter((zone) => !duplicates.has(zone.name));
}

/**
 * Custom Shopify delivery profiles (default false, one location group) as Commerce shipping profiles to review: the name, the products by handle
 * (Commerce keeps Shopify's handles on import), and the zones mapped as the general profile's are. A profile whose products or zones were cut short,
 * or that has no zone left, is skipped with a reason; so is a second profile of the same name.
 */
export function shippingProfiles(profiles: Delivery[], currency: string, skipped: Set<string>): ImportedShippingProfile[] {
  const out = new Map<string, ImportedShippingProfile>();
  // Every name seen, kept apart from `out`: a name dropped as a duplicate stays dropped however many more profiles share it.
  const seen = new Set<string>();
  for (const profile of profiles) {
    if (profile.default) continue;
    if (!mappableCustom(profile)) continue; // shippingZones reports it
    const name = profile.name!.trim().slice(0, 120);
    const duplicates = new Set<string>();
    const zones = profileZones(profile, currency, skipped, duplicates);
    if (!zones) continue;
    if (duplicates.size) skipped.add("Duplicate zone or shipping method names need review");
    const kept = zones.filter((zone) => !duplicates.has(zone.name));
    if (!kept.length) {
      skipped.add("A product-specific shipping profile has no zone the preview can map");
      continue;
    }
    if (seen.has(name)) {
      skipped.add("Duplicate shipping profile names need review");
      out.delete(name);
      continue;
    }
    seen.add(name);
    const handles = [...new Set(profile.profileItems!.nodes.flatMap((item) => (item.product?.handle ? [item.product.handle] : [])))].sort();
    out.set(name, { name, productHandles: handles, zones: kept });
  }
  return [...out.values()];
}
