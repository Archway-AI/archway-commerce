import { cache } from "react";
import { engineOrgFetch } from "./engine.ts";
import type { ShopSettingsView } from "./engine-types.ts";
import type { SessionData } from "./session.ts";

type CountryLocationLike = {
  active?: boolean;
  isDefault?: boolean;
  address?: { countryCode?: string | null } | null;
};

const ISO_COUNTRY = /^[A-Z]{2}$/;

function validCountry(raw: string | null | undefined): string | null {
  const code = raw?.trim().toUpperCase();
  return code && ISO_COUNTRY.test(code) ? code : null;
}

function countryFromShop(shop: Pick<ShopSettingsView, "countryCode" | "address"> | null | undefined): string | null {
  return validCountry(shop?.countryCode) ?? validCountry(shop?.address?.countryCode);
}

export function resolveDefaultCountry(
  shop: Pick<ShopSettingsView, "countryCode" | "address"> | null | undefined,
  locations: readonly CountryLocationLike[] = [],
): string {
  const fromShop = countryFromShop(shop);
  if (fromShop) return fromShop;
  const active = locations.filter((l) => l.active !== false);
  const ordered = [...active].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  for (const loc of ordered) {
    const code = validCountry(loc.address?.countryCode);
    if (code) return code;
  }
  return "US";
}

export const getShopCountry = cache(async (session: SessionData): Promise<string> => {
  const shopRes = await engineOrgFetch<ShopSettingsView>(session, "/shop");
  const shop = shopRes.ok ? shopRes.data : null;
  const fromShop = countryFromShop(shop);
  if (fromShop) return fromShop;
  const locRes = await engineOrgFetch<{ locations: CountryLocationLike[] }>(session, "/locations");
  return resolveDefaultCountry(shop, locRes.ok ? locRes.data.locations : []);
});
