import { addressLine, locationChanges, type LocationValues } from "./location-values.ts";

export type LocationSummary = {
  id: string;
  name: string;
  address: Partial<Record<"address1" | "address2" | "city" | "provinceCode" | "zip" | "countryCode", string | null>>;
  isDefault: boolean;
  active: boolean;
  fulfillsOnlineOrders: boolean;
};

export type LocationStatusFilter = "all" | "active" | "inactive";
export type LocationFulfillmentFilter = "all" | "online" | "offline";

export type LocationDisplayOptions = {
  showStatus: boolean;
  showFulfillment: boolean;
};

export const DEFAULT_DISPLAY_OPTIONS: LocationDisplayOptions = {
  showStatus: true,
  showFulfillment: true,
};

export type LocationFilterCriteria = {
  query: string;
  status: LocationStatusFilter;
  fulfillment: LocationFulfillmentFilter;
};

export function filterLocations(locations: readonly LocationSummary[], criteria: LocationFilterCriteria): LocationSummary[] {
  const q = criteria.query.trim().toLowerCase();
  return locations.filter((location) => {
    if (criteria.status === "active" && !location.active) return false;
    if (criteria.status === "inactive" && location.active) return false;
    if (criteria.fulfillment === "online" && !location.fulfillsOnlineOrders) return false;
    if (criteria.fulfillment === "offline" && location.fulfillsOnlineOrders) return false;
    if (!q) return true;
    const haystack = [location.name, addressLine(location.address)].join(" ").toLowerCase();
    return haystack.includes(q);
  });
}

/**
 * Builds the POST /locations payload. Always includes `address.countryCode` so submitting with a blank
 * country yields a targeted field error on Country/region rather than a generic missing-address error.
 */
export function locationCreatePayload(values: LocationValues) {
  const changes = locationChanges(values);
  return {
    ...changes,
    address: {
      ...(changes.address ?? {}),
      countryCode: values.address.countryCode.trim(),
    },
  };
}
