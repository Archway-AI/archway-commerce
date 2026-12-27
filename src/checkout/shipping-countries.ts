import type { Queryable } from "../db/client.ts";
import { countriesInMarket, countriesOfMarket, type Market } from "../markets/store.ts";

export const configuredShippingCountries = (setting?: string) =>
  setting?.split(",").map(country => country.trim().toUpperCase()).filter(Boolean);

type Destination = {
  zone?: { countries: string[] };
  shippingCountries?: string[];
  shopCountry: string;
  marketId: string | null;
};

/** Named zones determine their own countries. A wildcard or missing zone falls back to the checkout setting,
 * then to the shop country. Only the implicit shop default may give way to the priced market's own countries. */
export async function shippingDestinations(q: Queryable, orgId: string, destination: Destination, markets?: Market[]) {
  const { zone, shippingCountries, shopCountry, marketId } = destination;
  const zoneCountries = zone && !zone.countries.includes("*") ? zone.countries : null;
  const listed = zoneCountries ?? (shippingCountries?.length ? shippingCountries : null);
  let shipTo = await countriesInMarket(q, orgId, marketId, listed ?? [shopCountry], markets);
  if (!listed && !shipTo.length && marketId) shipTo = await countriesOfMarket(q, orgId, marketId, markets);
  return { shipTo, zoneCountries: zoneCountries ? shipTo : [] };
}
