// Locations as the admin reads them (engine route /locations). Client-safe: types and pure helpers only.

export type LocationStock = { onHand: number; committed: number; incoming: number; items: number };

export type ShopLocation = {
  id: string;
  name: string;
  address: Record<string, string | null>;
  fulfillsOnlineOrders: boolean;
  isDefault: boolean;
  active: boolean;
  /** Present once the engine reports stock with the list (E-C); a missing value reads as no stock. */
  stock?: LocationStock | undefined;
  openTransfers?: number | undefined;
};

export const COUNTRIES: { code: string; name: string }[] = [
  { code: "US", name: "United States" },
  { code: "CA", name: "Canada" },
  { code: "GB", name: "United Kingdom" },
  { code: "AU", name: "Australia" },
  { code: "NZ", name: "New Zealand" },
  { code: "IE", name: "Ireland" },
  { code: "DE", name: "Germany" },
  { code: "FR", name: "France" },
  { code: "ES", name: "Spain" },
  { code: "IT", name: "Italy" },
  { code: "NL", name: "Netherlands" },
  { code: "MX", name: "Mexico" },
  { code: "JP", name: "Japan" },
  { code: "SG", name: "Singapore" },
];

export function countryName(code: string | null | undefined): string {
  if (!code) return "";
  return COUNTRIES.find((c) => c.code === code)?.name ?? code;
}

/** One line for a list: "Brooklyn, NY, United States". Empty parts are dropped. */
export function addressLine(address: Record<string, string | null> | undefined): string {
  if (!address) return "";
  return [address.city, address.provinceCode, countryName(address.countryCode)].filter((p): p is string => !!p && p.trim() !== "").join(", ");
}

/** The units a location holds, for the list: "42 units" or "No stock". */
export function stockSummary(stock: LocationStock | undefined): string {
  if (!stock || (stock.onHand === 0 && stock.incoming === 0)) return "No stock";
  const parts = [`${stock.onHand.toLocaleString("en-US")} in stock`];
  if (stock.incoming > 0) parts.push(`${stock.incoming.toLocaleString("en-US")} on the way`);
  return parts.join(", ");
}

/**
 * The reason a deactivation was refused, in plain language. The engine already words its userErrors for merchants; a code with no message
 * falls back to a sentence here, and an unknown code to a generic one. Codes never reach the screen.
 */
const REFUSAL_FALLBACK: Record<string, string> = {
  CANNOT_DISABLE_DEFAULT_LOCATION: "This is your default location. Make another location the default before you deactivate it.",
  LOCATION_HAS_INCOMING_INVENTORY: "Stock is still on its way to this location. Receive or close the open purchase orders and transfers first.",
  LOCATION_HAS_ACTIVE_TRANSFERS: "This location has open transfers. Finish or cancel them first.",
  LOCATION_HAS_INVENTORY: "Stock remains at this location. Choose another location to move it to.",
  LOCATION_HAS_FULFILLMENT_ORDERS: "This location still has orders waiting to be fulfilled.",
  DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE: "Choose an active location to move the stock to.",
};

export function refusalMessage(error: { message?: string | undefined; code?: string | undefined }): string {
  const message = error.message?.trim();
  if (message && !/^[A-Z_]+$/.test(message)) return message;
  return (error.code && REFUSAL_FALLBACK[error.code]) || "This location could not be deactivated.";
}

/** The locations a deactivated location's stock can move to: active, and not the one being closed. */
export function relocationTargets(all: readonly ShopLocation[], leavingId: string): ShopLocation[] {
  return all.filter((l) => l.active && l.id !== leavingId);
}
