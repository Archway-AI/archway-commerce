import { expect, it } from "vitest";
import { locationChanges, locationValues } from "../../src/app/(admin)/settings/locations/location-values.ts";

it("builds LocationAddInput with a country and optional fulfillment", () => {
  const values = locationValues();
  values.name = "Pier";
  values.address.countryCode = "CA";
  values.fulfillsOnlineOrders = false;
  expect(locationChanges(values)).toEqual({ name: "Pier", address: { countryCode: "CA" }, fulfillsOnlineOrders: false });
});

it("sends only edited fields and keeps private address details out of the form", () => {
  const original = locationValues({
    name: "Pier", address: { city: "Victoria", countryCode: "CA", phone: "private" }, fulfillsOnlineOrders: true,
  });
  expect(original.address).not.toHaveProperty("phone");
  expect(locationChanges(original, original)).toEqual({});
  const updated = { ...original, address: { ...original.address, city: "" } };
  expect(locationChanges(updated, original)).toEqual({ address: { city: null } });
});
