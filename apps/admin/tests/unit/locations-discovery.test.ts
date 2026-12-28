import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DISPLAY_OPTIONS,
  filterLocations,
  locationCreatePayload,
  type LocationSummary,
} from "../../src/app/(admin)/settings/locations/locations-filter.ts";
import { locationValues } from "../../src/app/(admin)/settings/locations/location-values.ts";

const LOCATIONS: LocationSummary[] = [
  {
    id: "loc-1",
    name: "Brooklyn warehouse",
    address: { address1: "100 Main St", city: "Brooklyn", provinceCode: "NY", zip: "11201", countryCode: "US" },
    isDefault: true,
    active: true,
    fulfillsOnlineOrders: true,
  },
  {
    id: "loc-2",
    name: "Parity QA - Offline fulfillment - 20261211",
    address: { city: "Toronto", provinceCode: "ON", countryCode: "CA" },
    isDefault: false,
    active: true,
    fulfillsOnlineOrders: false,
  },
  {
    id: "loc-3",
    name: "Closed annex",
    address: { city: "Seattle", provinceCode: "WA", countryCode: "US" },
    isDefault: false,
    active: false,
    fulfillsOnlineOrders: false,
  },
];

describe("locations discovery and create payload (Item 38)", () => {
  it("filters locations by search query across name and address fields", () => {
    expect(filterLocations(LOCATIONS, { query: "toronto", status: "all", fulfillment: "all" }).map((l) => l.id)).toEqual(["loc-2"]);
    expect(filterLocations(LOCATIONS, { query: "11201", status: "all", fulfillment: "all" }).map((l) => l.id)).toEqual(["loc-1"]);
    expect(filterLocations(LOCATIONS, { query: "annex", status: "all", fulfillment: "all" }).map((l) => l.id)).toEqual(["loc-3"]);
  });

  it("filters locations by status and fulfillment mode", () => {
    expect(filterLocations(LOCATIONS, { query: "", status: "active", fulfillment: "all" }).map((l) => l.id)).toEqual(["loc-1", "loc-2"]);
    expect(filterLocations(LOCATIONS, { query: "", status: "inactive", fulfillment: "all" }).map((l) => l.id)).toEqual(["loc-3"]);
    expect(filterLocations(LOCATIONS, { query: "", status: "active", fulfillment: "offline" }).map((l) => l.id)).toEqual(["loc-2"]);
    expect(filterLocations(LOCATIONS, { query: "", status: "all", fulfillment: "online" }).map((l) => l.id)).toEqual(["loc-1"]);
  });

  it("shows status by default in table display options", () => {
    expect(DEFAULT_DISPLAY_OPTIONS.showStatus).toBe(true);
    expect(DEFAULT_DISPLAY_OPTIONS.showFulfillment).toBe(true);
  });

  it("always includes address.countryCode in locationCreatePayload so blank country produces a field-level countryCode error instead of missing-object error", () => {
    const blankCountry = locationValues();
    blankCountry.name = "Parity QA - Offline fulfillment - 20261211";
    blankCountry.fulfillsOnlineOrders = false;
    expect(locationCreatePayload(blankCountry)).toEqual({
      name: "Parity QA - Offline fulfillment - 20261211",
      fulfillsOnlineOrders: false,
      address: { countryCode: "" },
    });

    const withUs = locationValues();
    withUs.name = "Parity QA - Offline fulfillment - 20261211";
    withUs.address.countryCode = "US";
    withUs.fulfillsOnlineOrders = false;
    expect(locationCreatePayload(withUs)).toEqual({
      name: "Parity QA - Offline fulfillment - 20261211",
      fulfillsOnlineOrders: false,
      address: { countryCode: "US" },
    });
  });
});

it("explains the default after fulfillment and keeps deactivation out of its actions", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { LocationDetailForm, LocationActions } = await import("../../src/app/(admin)/settings/locations/location-detail.tsx");
  const location = { id: "a", name: "Depot", address: {}, active: true, isDefault: true, fulfillsOnlineOrders: false };
  const html = renderToStaticMarkup(createElement(LocationDetailForm, { location, countries: [] }));
  expect(html).toMatch(/Location name.*Fulfillment.*Default location.*first make another active location/);
  expect(renderToStaticMarkup(createElement(LocationActions, { location }))).not.toMatch(/Make default|Deactivate/);
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
