// Location search and lookup: opt-in publication, the specification's relations and filters, and a shop's locations staying inside that shop.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { after, before, describe, test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { inventoryLevels, locations, metafields } from "../db/schema.ts";
import { geodesicMeters, lookupLocations, openAt, searchLocations } from "./location.ts";
import type { PublicLocation } from "./location.ts";

type Json = any;

describe("search_locations and lookup_locations", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let a: Awaited<ReturnType<typeof seedShop>>;
  let b: Awaited<ReturnType<typeof seedShop>>;
  let legacy = 1n;
  const deps = (s: { orgId: string }) => ({ db: t.db, orgId: s.orgId, storefrontUrl: "https://shop.example" });
  const search = (s: { orgId: string }, location: Json = {}) => searchLocations(deps(s), { location }) as Promise<Json>;
  const lookup = (s: { orgId: string }, location: Json) => lookupLocations(deps(s), { location }) as Promise<Json>;
  const gid = (id: string) => `gid://shopify/Location/${id}`;

  /** A location, public unless `meta.public` says otherwise. `meta` values that are not text are written as JSON. */
  async function place(s: { orgId: string }, name: string, meta: Record<string, unknown> = {}, address: Json = { address1: "1 Main St", city: "Toronto", provinceCode: "ON", zip: "M5V 1A1", countryCode: "CA", phone: "+1 555 0100" }, stockFor: string[] = []) {
    const id = randomUUIDv7();
    await t.db.insert(locations).values({ orgId: s.orgId, id, name, address, fulfillsOnlineOrders: false });
    for (const [key, v] of Object.entries({ public: true, ...meta })) {
      await t.db.insert(metafields).values({ orgId: s.orgId, id: randomUUIDv7(), legacyId: legacy++, ownerType: "LOCATION", ownerId: id, namespace: "ucp", key, type: typeof v === "string" ? "single_line_text_field" : "json", value: typeof v === "string" ? v : JSON.stringify(v) });
    }
    for (const variantId of stockFor) await t.db.insert(inventoryLevels).values({ orgId: s.orgId, variantId, locationId: id, onHand: 5 });
    return id;
  }

  before(async () => { t = await testDatabase("loc"); a = await seedShop(t.db); b = await seedShop(t.db); });
  after(async () => { await t.drop(); });

  test("the geodesic distance matches Vincenty's published check value", () => {
    // Flinders Peak to Buninyong, from Vincenty (1975): 54972.271 m.
    assert.ok(Math.abs(geodesicMeters(-37.95103341666667, 144.42486788888888, -37.65282113888889, 143.92649552777777) - 54972.271) < 0.01);
    assert.equal(geodesicMeters(10, 20, 10, 20), 0);
  });

  test("a location is private until the merchant makes it public, and a private id reads as not found", async () => {
    const hidden = await place(a, "Back office", { public: "false" });
    const shown = await place(a, "Front store");
    const none = await place(a, "No flag", {}, undefined);
    await t.db.delete(metafields).where(and(eq(metafields.orgId, a.orgId), eq(metafields.ownerId, none), eq(metafields.key, "public")));
    const r = await search(a);
    assert.deepEqual(r.locations.map((l: Json) => l.name), ["Front store"]);
    assert.equal(r.locations[0].id, gid(shown));
    const native = await lookup(a, { ids: [`gid://archway/Location/${shown}`, `gid://Shopify/Location/${shown}`, `gid://archway/location/${shown}`] });
    assert.deepEqual(native.locations.map((l: Json) => l.id), [gid(shown)]);
    assert.deepEqual(native.locations[0].inputs, [{ id: gid(shown) }]);
    assert.deepEqual(native.messages.map((m: Json) => m.path), ["$.location.ids[1]", "$.location.ids[2]"]);
    const l = await lookup(a, { ids: [gid(hidden), gid(none), gid(randomUUIDv7()), "gid://shopify/Location/12345", "x"] });
    assert.deepEqual(l.locations, []);
    assert.equal(l.messages.length, 5);
    assert.ok(l.messages.every((m: Json) => m.type === "info" && m.code === "not_found"), "a private location and a missing one answer the same way");
  });

  test("only the specification's fields are shown, with the address in UCP's names", async () => {
    const r = await search(a, { query: "front" });
    assert.deepEqual(r.locations[0].address, { street_address: "1 Main St", address_locality: "Toronto", address_region: "ON", postal_code: "M5V 1A1", address_country: "CA" });
    assert.equal(JSON.stringify(r).includes("+1 555 0100"), false, "the phone number is not published");
    assert.deepEqual(Object.keys(r.locations[0]).sort(), ["address", "id", "name"]);
    assert.equal(r.ucp.capabilities["dev.ucp.common.location.search"][0].version, "2026-08-25");
  });

  test("distance is inclusive, never derived, and a location without geo does not match", async () => {
    const tower = await place(a, "Tower store", { geo: { latitude: 43.6426, longitude: -79.3871 } });
    const center = { latitude: 43.6453, longitude: -79.3806 }; // Union Station
    const d = geodesicMeters(center.latitude, center.longitude, 43.6426, -79.3871);
    assert.ok(d > 400 && d < 800, `${d}`);
    const within = await search(a, { distance: { center, max: d } });
    assert.deepEqual(within.locations.map((l: Json) => l.id), [gid(tower)], "exact equality matches");
    assert.deepEqual((await search(a, { distance: { center, max: d - 0.001 } })).locations, []);
    await assert.rejects(search(a, { distance: { max: 1000 } }), /center/);
    await assert.rejects(search(a, { distance: { center, max: -1 } }), /distance/);
    await assert.rejects(search(a, { distance: { center: { latitude: 91, longitude: 0 }, max: 1 } }), /distance/);
    assert.equal(within.locations[0].geo.latitude, 43.6426);
  });

  test("serves and unknown filters are refused with an actionable error, never ignored", async () => {
    await assert.rejects(search(a, { serves: { address: { address_country: "CA" } } }), /serves is not supported/);
    await assert.rejects(search(a, { serves: {} }), /exactly one target/);
    await assert.rejects(search(a, { serves: { point: { latitude: 1, longitude: 1 }, address: { address_country: "CA" } } }), /exactly one target/);
    await assert.rejects(search(a, { serves: { address: {} } }), /at least one of/);
    await assert.rejects(search(a, { serves: { "com.example.zone": {} } }), /not a service target/);
    await assert.rejects(search(a, { filters: { vegan: true } }), /filters\.vegan is not supported/);
    await assert.rejects(search(a, { nearby: true }), /location\.nearby is not supported/);
    await assert.rejects(search(a, { filters: { hours: { open_at: "tomorrow" } } }), /open_at/);
    await assert.rejects(search(a, { filters: { items: ["a", "a"] } }), /distinct/);
    await assert.rejects(searchLocations(deps(a), {}), /location is required/);
  });

  test("hours: evaluated in the location's timezone, with overnight carry, exceptions and unknown schedules", async () => {
    const weekdays = ["monday", "tuesday", "wednesday", "thursday", "friday"].map((day) => ({ day, opens: "09:00", closes: "17:00" }));
    const store = await place(a, "Hours store", { timezone: "America/Toronto", hours: weekdays, exception_hours: [{ valid_from: "2026-12-08", valid_through: "2026-12-08", title: "Closed" }, { valid_from: "2026-12-09", valid_through: "2026-12-09", opens: "12:00", closes: "13:00" }] });
    const bar = await place(a, "Night bar", { timezone: "America/Toronto", hours: [{ day: "friday", opens: "18:00", closes: "02:00" }] });
    const noHours = await place(a, "Unknown hours");
    const openAtZ = async (instant: string) => (await search(a, { filters: { hours: { open_at: instant } } })).locations.map((l: Json) => l.name).sort();
    // Mon 2026-12-07 10:00 Toronto (UTC-5) is 15:00Z.
    assert.deepEqual(await openAtZ("2026-12-07T15:00:00Z"), ["Hours store"]);
    assert.deepEqual(await openAtZ("2026-12-07T10:00:00-05:00"), ["Hours store"], "the offset names the instant, not the timezone");
    assert.deepEqual(await openAtZ("2026-12-07T22:00:00Z"), [], "17:00 local is closed at the closing minute");
    assert.deepEqual(await openAtZ("2026-12-07T21:59:00Z"), ["Hours store"]);
    assert.deepEqual(await openAtZ("2026-12-08T15:00:00Z"), [], "an exception closure replaces the weekly schedule");
    assert.deepEqual(await openAtZ("2026-12-09T17:30:00Z"), ["Hours store"], "a timed exception: 12:30 local");
    assert.deepEqual(await openAtZ("2026-12-09T15:00:00Z"), [], "and 10:00 local is outside it");
    // Friday 2026-12-11 19:00 local is open; Saturday 01:00 local carries from Friday; Saturday 03:00 does not.
    assert.deepEqual(await openAtZ("2026-12-12T00:00:00Z"), ["Night bar"]);
    assert.deepEqual(await openAtZ("2026-12-12T06:00:00Z"), ["Night bar"]);
    assert.deepEqual(await openAtZ("2026-12-12T08:00:00Z"), []);
    assert.ok(![store, bar].includes(noHours));
    const pub: PublicLocation = { id: "x", name: "x", address: {}, timezone: "UTC", exceptions: [{ valid_from: "2026-12-12", valid_through: "2026-12-12", title: "Closed" }], hours: [{ day: "friday", opens: "22:00", closes: "03:00" }] };
    assert.equal(openAt(pub, new Date("2026-12-12T01:00:00Z")), false, "an exception takes authority at local midnight, ending a carried interval");
    assert.equal(openAt(pub, new Date("2026-12-11T23:00:00Z")), true);
    assert.equal(openAt({ ...pub, timezone: undefined }, new Date("2026-12-11T23:00:00Z")), false);
  });

  test("invalid schedule data is not published, so the location is simply not open", async () => {
    await place(a, "Broken hours", { timezone: "America/Toronto", hours: [{ day: "monday", opens: "09:00", closes: "09:00" }] });
    await place(a, "Bad zone", { timezone: "Mars/Olympus", hours: [{ day: "monday", opens: "09:00", closes: "17:00" }] });
    const r = await search(a, { query: "broken" });
    assert.equal(r.locations[0].hours, undefined);
    assert.equal(r.locations[0].timezone, undefined);
    assert.deepEqual((await search(a, { query: "bad zone", filters: { hours: { open_at: "2026-12-07T15:00:00Z" } } })).locations, []);
  });

  test("amenities need an exact key, and the response carries them with their descriptions", async () => {
    const pickup = "dev.ucp.amenity.shopping.in_store_pickup";
    await place(a, "Pickup store", { amenities: { [pickup]: "In-store pickup", "dev.ucp.amenity.parking": "Free parking" } });
    const r = await search(a, { filters: { amenities: [pickup] } });
    assert.deepEqual(r.locations.map((l: Json) => l.name), ["Pickup store"]);
    assert.deepEqual(r.locations[0].amenities[pickup], { description: "In-store pickup" });
    assert.deepEqual((await search(a, { filters: { amenities: [pickup, "dev.ucp.amenity.wi_fi"] } })).locations, []);
    assert.deepEqual((await search(a, { filters: { amenities: ["dev.ucp.amenity"] } })).locations, [], "a prefix is not a match");
    await assert.rejects(search(a, { filters: { amenities: ["Parking"] } }), /reverse-domain/);
  });

  test("items: a yes or no from this location's stock, for variants the storefront shows", async () => {
    const stocked = await place(a, "Stocked store", {}, undefined, [a.B.id]);
    const other = await place(a, "Bare store");
    const r = await search(a, { filters: { items: [a.B.gid] } });
    assert.ok(r.locations.some((l: Json) => l.id === gid(stocked)));
    assert.ok(!r.locations.some((l: Json) => l.id === gid(other)), "no stock here");
    assert.deepEqual((await search(a, { filters: { items: ["gid://shopify/ProductVariant/999999"] } })).locations, [], "an unknown item excludes every location");
    assert.deepEqual((await search(a, { filters: { items: ["not-an-id"] } })).locations, []);
    assert.equal(JSON.stringify(r).includes('"on_hand"'), false);
    assert.equal(/"(quantity|units|on_hand|available|inventory)/i.test(JSON.stringify(r.locations)), false, "never a stock number");
    const both = await search(a, { filters: { items: [a.A.gid, a.B.gid] } });
    assert.ok(!both.locations.some((l: Json) => l.id === gid(stocked)), "every item must be available there");
  });

  test("a shop never sees another shop's locations, by search or by id", async () => {
    const theirs = await place(b, "Shop B store");
    assert.equal((await search(a, { query: "Shop B" })).locations.length, 0);
    assert.deepEqual((await search(b)).locations.map((l: Json) => l.name), ["Shop B store"]);
    const l = await lookup(a, { ids: [gid(theirs)] });
    assert.deepEqual(l.locations, []);
    assert.equal(l.messages[0].code, "not_found");
    assert.deepEqual((await lookup(b, { ids: [gid(theirs)] })).locations.map((x: Json) => x.name), ["Shop B store"]);
  });

  test("pagination is by cursor with a total, and a cursor this server did not issue is refused", async () => {
    const all = await search(a, { pagination: { limit: 1000 } });
    assert.ok(all.locations.length > 3);
    const first = await search(a, { pagination: { limit: 2 } });
    assert.equal(first.locations.length, 2);
    assert.equal(first.pagination.has_next_page, true);
    assert.equal(first.pagination.total_count, all.locations.length);
    const second = await search(a, { pagination: { limit: 2, cursor: first.pagination.cursor } });
    assert.deepEqual([...first.locations, ...second.locations].map((l: Json) => l.id), all.locations.slice(0, 4).map((l: Json) => l.id));
    const last = await search(a, { pagination: { limit: all.locations.length } });
    assert.deepEqual(last.pagination, { has_next_page: false, total_count: all.locations.length });
    await assert.rejects(search(a, { pagination: { cursor: "zzz" } }), /cursor/);
    await assert.rejects(search(a, { pagination: { limit: 0 } }), /limit/);
  });

  test("lookup dedupes, reports the ids that named each location, and refines with the same filters", async () => {
    const [{ id }] = (await search(a, { query: "Front store" })).locations;
    const upper = gid(id.split("/").at(-1).toUpperCase());
    const l = await lookup(a, { ids: [id, id, upper] });
    assert.equal(l.locations.length, 1);
    assert.deepEqual(l.locations[0].inputs, [{ id }, { id: upper }]);
    const open = await lookup(a, { ids: [id], filters: { hours: { open_at: "2026-12-07T15:00:00Z" } } });
    assert.deepEqual(open.locations, [], "resolved, then refused by the filter: omitted, not an error");
    assert.equal(open.messages, undefined);
    await assert.rejects(lookup(a, { ids: [] }), /ids/);
    await assert.rejects(lookup(a, { ids: [id], serves: { point: { latitude: 1, longitude: 1 } } }), /serves is not supported/);
    const many = Array.from({ length: 27 }, (_, i) => gid(randomUUIDv7().slice(0, 30) + String(i).padStart(6, "0")));
    const capped = await lookup(a, { ids: many });
    const limit = capped.messages.find((m: Json) => m.code === "batch_limit_applied");
    assert.ok(limit && /25/.test(limit.content) && /2 were not processed/.test(limit.content));
    assert.equal(capped.messages.filter((m: Json) => m.code === "not_found").length, 25, "the omitted suffix is not reported as unresolved");
  });
});
