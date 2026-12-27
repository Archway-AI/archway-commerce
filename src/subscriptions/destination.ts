// Where a subscription's renewals may ship once a draft gives the contract its own address. Checkout holds an order whose address is outside the
// zone it priced, outside its local delivery zone, or in another market (src/checkout/orders.ts); a contract's new address is held to the same
// rules: a draft commit refuses it (drafts.ts), and a checkout-origin renewal is held for review if the shop's zones or markets changed since (webhooks.ts).
import { and, eq } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { checkouts, orders, shippingRates, shippingZones } from "../db/schema.ts";
import type { ShippingOffer } from "../db/schema.ts";
import { shippingKindOf, zoneCoversAddress, zoneIdOfRate } from "../fulfillment/local-delivery.ts";
import { assignedMarket, readMarkets, unmatchedCountry } from "../markets/store.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { ContractRow } from "./contracts.ts";

const regionOf = (country: string, region: string) => {
  const r = region.toUpperCase();
  return r.startsWith(`${country}-`) ? r.slice(country.length + 1) : r;
};

/** Why the contract cannot ship to `address`, first problem first; empty when it can. */
export async function destinationProblems(q: Queryable, orgId: string, c: ContractRow, address: MailingAddress): Promise<string[]> {
  const problems: string[] = [];
  const country = address.countryCode?.trim().toUpperCase() || null;
  const region = (address.provinceCode ?? address.province)?.trim().toUpperCase() || null;
  const place = `${country ?? "no country"}${region ? `-${region}` : ""}`;
  const [origin] = c.originOrderId
    ? await q.select({ shippingMethod: orders.shippingMethod }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, c.originOrderId))) : [];
  const [checkout] = c.checkoutId
    ? await q.select({ offer: checkouts.shippingOptions, marketId: checkouts.marketId }).from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, c.checkoutId))) : [];

  const method = origin?.shippingMethod as { kind?: string; rateId?: string } | null | undefined;
  const kind = method?.rateId ? shippingKindOf({ id: method.rateId, kind: method.kind ?? "flat" }) : method?.kind;
  if (kind === "pickup") problems.push("This subscription is picked up in store: it has no shipping address to change");
  const zoneId = kind === "local_delivery" ? zoneIdOfRate(method?.rateId) : null;
  if (kind === "local_delivery" && (!zoneId || !(await zoneCoversAddress(q, orgId, zoneId, { country, postal_code: address.zip })))) {
    problems.push(`This subscription is delivered locally, and ${place} ${address.zip ?? ""} is outside the local delivery zone it was priced for`.replace(/ +/g, " "));
  }

  // The zone the checkout priced shipping for, as src/checkout/orders.ts holds an order outside it.
  const offer = checkout?.offer as ShippingOffer | null | undefined;
  if (offer && country && offer.countries.length && !offer.countries.includes(country)) {
    problems.push(`The shipping address is in ${country}, outside the zone this subscription's shipping was priced for`);
  }
  if (offer?.regions.length && !(country && region && offer.regions.some((r) => regionOf(country, r) === region))) {
    problems.push(`The shipping address is in ${place}, outside the regions this subscription's shipping was priced for`);
  }
  // Keep zones without active rates in the result so only shops with no active zones bypass the coverage check.
  if (kind !== "local_delivery" && kind !== "pickup") {
    const zones = await q.select({ countries: shippingZones.countries, regions: shippingZones.regions, rateId: shippingRates.id }).from(shippingZones)
      .leftJoin(shippingRates, and(eq(shippingRates.orgId, shippingZones.orgId), eq(shippingRates.zoneId, shippingZones.id), eq(shippingRates.active, true)))
      .where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.active, true)));
    const covered = !zones.length || (!!country && zones.some((z) => {
      if (z.rateId === null) return false;
      const byCountry = z.countries.some((x) => x.toUpperCase() === country);
      if (!z.regions.length) return byCountry || z.countries.includes("*");
      return byCountry && !!region && z.regions.some((r) => regionOf(country, r) === region);
    }));
    if (!covered) problems.push(`The shop does not ship to ${place}: none of its shipping zones covers it`);
  }

  // The contract bills in the market its checkout priced in; an address another market serves is priced in that market's currency and prices.
  if (country) {
    const markets = await readMarkets(q, orgId);
    const market = assignedMarket(markets.filter(m => m.enabled), country);
    if (!market && (checkout?.marketId || unmatchedCountry(markets, country))) {
      problems.push(`No active market serves the shipping address in ${country}`);
    } else if (checkout?.marketId ? market?.id !== checkout.marketId : market && market.currency.trim().toUpperCase() !== c.currency.trim().toUpperCase()) {
      problems.push(`The shipping address is in ${country}, which another market serves: this subscription bills in ${c.currency} at its own market's prices`);
    }
  }
  return problems;
}
