// What the shipping pages read, in one place: the zones and rates, the locations (for "n of n locations") and the shop's currency.
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ShippingListResponse, ShopSettingsView } from "../../../../lib/engine-types.ts";
import type { ManagedShippingView } from "../../../../lib/settings-types.ts";
import type { SessionData } from "../../../../lib/session.ts";

export type ShippingLocation = { id: string; name: string; isDefault?: boolean; active: boolean; fulfillsOnlineOrders: boolean; address: Partial<Record<"address1" | "address2" | "city" | "provinceCode" | "zip" | "countryCode", string | null>> };

export async function loadShipping(session: SessionData) {
  const [shipping, shop, locations] = await Promise.all([
    engineOrgFetch<ShippingListResponse>(session, "/shipping"),
    engineOrgFetch<ShopSettingsView>(session, "/shop"),
    // A store has a handful of locations; one page of 100 covers the count the profile row shows.
    engineOrgFetch<{ locations: ShippingLocation[] }>(session, "/locations?first=100"),
  ]);
  const currency = shop.ok ? shop.data.currencyCode : session.principal.currency;
  return { shipping, currency, locations: locations.ok ? locations.data.locations : null };
}

/** The shop's Archway Shipping account, or null when the engine did not answer. */
export async function loadManagedShipping(session: SessionData): Promise<ManagedShippingView | null> {
  const res = await engineOrgFetch<ManagedShippingView>(session, "/shipping/managed");
  return res.ok ? res.data : null;
}

/** Country names, made on the server so the page and its dialogs agree (the browser's list can differ). `*` is the rest of the world. */
export function countryNames(codes: readonly string[]): Record<string, string> {
  const display = new Intl.DisplayNames(["en"], { type: "region" });
  return Object.fromEntries(codes.filter((c) => /^[A-Z]{2}$/.test(c)).map((c) => [c, display.of(c) ?? c]));
}

/** "1 of 2 locations": the active locations that fulfill online orders, out of the active ones. */
export function locationsSummary(locations: readonly ShippingLocation[] | null): string {
  if (!locations) return "Locations unavailable";
  const active = locations.filter((l) => l.active);
  const fulfilling = active.filter((l) => l.fulfillsOnlineOrders).length;
  return `${fulfilling} of ${active.length} ${active.length === 1 ? "location" : "locations"}`;
}
