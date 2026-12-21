export const addressLabels = {
  address1: "Address", address2: "Apartment, suite, etc.", city: "City",
  provinceCode: "State/province", zip: "Postal code", countryCode: "Country/region",
} as const;
type AddressField = keyof typeof addressLabels;
export const addressFields = Object.keys(addressLabels) as AddressField[];

type Location = { name: string; address: Record<string, string | null>; fulfillsOnlineOrders: boolean };
export type LocationValues = { name: string; address: Record<AddressField, string>; fulfillsOnlineOrders: boolean };

export function locationValues(location?: Location): LocationValues {
  const address = Object.fromEntries(addressFields.map((key) => [key, location?.address[key] ?? ""])) as Record<AddressField, string>;
  return { name: location?.name ?? "", address, fulfillsOnlineOrders: location?.fulfillsOnlineOrders ?? true };
}

export function locationChanges(values: LocationValues, previous?: LocationValues) {
  const address = Object.fromEntries(addressFields
    .filter((key) => values.address[key] !== (previous?.address[key] ?? ""))
    .map((key) => [key, values.address[key].trim() || null]));
  return {
    ...(values.name.trim() !== previous?.name ? { name: values.name.trim() } : {}),
    ...(values.fulfillsOnlineOrders !== previous?.fulfillsOnlineOrders ? { fulfillsOnlineOrders: values.fulfillsOnlineOrders } : {}),
    ...(Object.keys(address).length ? { address } : {}),
  };
}

/** Format a location address on one line. */
export function addressLine(address: Partial<Record<AddressField, string | null>>, countryName = ""): string {
  const { address1, address2, city, provinceCode, zip } = address;
  return [address1, address2, [city, provinceCode, zip].filter(Boolean).join(" "), countryName || address.countryCode].map((p) => p?.trim()).filter(Boolean).join(", ");
}
