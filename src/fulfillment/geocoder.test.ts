import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { distanceKm, normalizePostcode, setGeocoder, StubGeocoder, geocoder } from "./geocoder.ts";
import type { GeocoderPort } from "./geocoder.ts";

/** The contract every geocoder adapter must meet; a real adapter's test replays recorded answers through it. */
export function geocoderContract(label: string, make: () => { port: GeocoderPort; known: { country: string; postcode: string } }) {
  describe(`geocoder port contract: ${label}`, () => {
    test("a known postcode has a point on the globe, however it is written", async () => {
      const { port, known } = make();
      const point = await port.locate(known);
      assert.ok(point && Math.abs(point.lat) <= 90 && Math.abs(point.lng) <= 180);
      assert.deepEqual(await port.locate({ country: known.country.toLowerCase(), postcode: ` ${known.postcode.toLowerCase()} ` }), point);
    });
    test("an unknown postcode is null, not an error", async () => {
      assert.equal(await make().port.locate({ country: "CA", postcode: "ZZZ ZZZ" }), null);
    });
  });
}

geocoderContract("stub", () => ({ port: new StubGeocoder().set("CA", "M5V 2T6", { lat: 43.6426, lng: -79.3871 }), known: { country: "CA", postcode: "M5V 2T6" } }));

describe("geocoder helpers", () => {
  test("distance: Toronto to Ottawa is about 350 km; a point to itself is nothing", () => {
    const toronto = { lat: 43.6532, lng: -79.3832 };
    const ottawa = { lat: 45.4215, lng: -75.6972 };
    const km = distanceKm(toronto, ottawa);
    assert.ok(km > 340 && km < 360, String(km));
    assert.equal(distanceKm(toronto, toronto), 0);
  });
  test("postcodes compare without spaces, dashes or case", () => assert.equal(normalizePostcode("m5v-2t 6"), "M5V2T6"));
  test("the adapter can be replaced and put back", async () => {
    const mine = new StubGeocoder().set("US", "10001", { lat: 40.75, lng: -73.99 });
    const before = setGeocoder(mine);
    try { assert.deepEqual(await geocoder().locate({ country: "US", postcode: "10001" }), { lat: 40.75, lng: -73.99 }); } finally { setGeocoder(before); }
  });
});
