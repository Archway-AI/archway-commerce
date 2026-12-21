// Local delivery: a location delivers itself, within zones. A zone is a list of postcodes (an entry ending in * is a prefix) or a radius around the
// location's point; each has a price and an optional minimum order. A zone that covers the cart's address is offered at checkout beside the shop's
// shipping rates, as a rate with the id `local:<zoneId>` (src/pricing/load.ts adds it to the engine's `shipping.pickup` list, so the pricing engine,
// which is a Wasm module and is not rebuilt for this, prices it like any rate: a flat price, and `minSubtotalMinor` as the minimum order).
//
// The order keeps what was chosen: `shippingMethod.kind = "local_delivery"` and the zone, so its fulfilment orders are `LOCAL` and carry the
// location's delivery instructions. When the stock is held at another location than the zone's, the order is moved to the zone's location if that
// location can take it (routeLocalDelivery); if it cannot, the order ships from where the stock is and a person decides.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { prepared } from "../db/prepared.ts";
import { localDeliverySettings, localDeliveryZones, locations } from "../db/schema.ts";
import type { EngineRate } from "../pricing/engine.ts";
import { array, bool, int, obj, optStr, queueEvent, str } from "../orders/common.ts";
import type { OrderRow } from "../orders/common.ts";
import { distanceKm, geocoder, normalizePostcode } from "./geocoder.ts";
import { moveFulfillmentOrder } from "./move.ts";
import { foLineStates, readSnapshot } from "./orders.ts";

export type ZoneRow = typeof localDeliveryZones.$inferSelect;
export const LOCAL_RATE_PREFIX = "local:";
export const localRateId = (zoneId: string) => `${LOCAL_RATE_PREFIX}${zoneId}`;
export const zoneIdOfRate = (rateId: string | null | undefined): string | null => (rateId?.startsWith(LOCAL_RATE_PREFIX) ? rateId.slice(LOCAL_RATE_PREFIX.length) : null);

// ---- input ------------------------------------------------------------------------------------------

const money = (value: unknown, field: string): bigint => {
  if (typeof value === "string" && /^\d{1,16}$/.test(value)) return BigInt(value);
  return BigInt(int(value, field, 0, Number.MAX_SAFE_INTEGER));
};
const number = (value: unknown, field: string, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new UserError(400, `${field} must be a number from ${min} to ${max}`, { field, code: "INVALID" });
  return value;
};

export type SettingsInput = { enabled?: boolean; instructions?: string; latitude?: number | null; longitude?: number | null };
export function settingsInput(raw: unknown): SettingsInput {
  const input = obj(raw, "body");
  const out: SettingsInput = {};
  if (input.enabled !== undefined) out.enabled = bool(input.enabled, "enabled");
  if (input.instructions !== undefined) out.instructions = optStr(input.instructions, "instructions", 2000) ?? "";
  if (input.latitude !== undefined) out.latitude = input.latitude === null ? null : number(input.latitude, "latitude", -90, 90);
  if (input.longitude !== undefined) out.longitude = input.longitude === null ? null : number(input.longitude, "longitude", -180, 180);
  if (!Object.keys(out).length) throw new UserError(400, "give enabled, instructions, latitude or longitude", { field: null, code: "INVALID" });
  return out;
}

export type ZoneInput = { name?: string; kind?: "postcodes" | "radius"; country?: string; postcodes?: string[]; radiusKm?: number | null; priceMinor?: bigint; minOrderMinor?: bigint | null; position?: number; active?: boolean };
export function zoneInput(raw: unknown, creating: boolean): ZoneInput {
  const input = obj(raw, "body");
  const out: ZoneInput = {};
  if (input.name !== undefined) out.name = str(input.name, "name", 100);
  if (input.kind !== undefined) {
    if (input.kind !== "postcodes" && input.kind !== "radius") throw new UserError(400, "kind must be postcodes or radius", { field: "kind", code: "INVALID" });
    out.kind = input.kind;
  }
  if (input.country !== undefined) {
    const country = typeof input.country === "string" ? input.country.toUpperCase() : "";
    if (!/^[A-Z]{2}$/.test(country)) throw new UserError(400, "country must be a two-letter country code", { field: "country", code: "INVALID" });
    out.country = country;
  }
  if (input.postcodes !== undefined) {
    out.postcodes = array(input.postcodes, "postcodes", 500).map((p, i) => {
      const code = normalizePostcode(str(p, `postcodes[${i}]`, 20));
      if (!/^[A-Z0-9]+\*?$/.test(code)) throw new UserError(400, `postcodes[${i}] is not a postcode or a prefix ending in *`, { field: `postcodes[${i}]`, code: "INVALID" });
      return code;
    });
  }
  if (input.radiusKm !== undefined) out.radiusKm = input.radiusKm === null ? null : number(input.radiusKm, "radiusKm", 0.1, 1000);
  if (input.priceMinor !== undefined) out.priceMinor = money(input.priceMinor, "priceMinor");
  if (input.minOrderMinor !== undefined) out.minOrderMinor = input.minOrderMinor === null ? null : money(input.minOrderMinor, "minOrderMinor");
  if (input.position !== undefined) out.position = int(input.position, "position", -1000, 1000);
  if (input.active !== undefined) out.active = bool(input.active, "active");
  if (creating) {
    for (const f of ["name", "kind", "country", "priceMinor"] as const) if (out[f] === undefined) throw new UserError(400, `${f} is required`, { field: f, code: "INVALID" });
    if (out.kind === "postcodes" && !out.postcodes?.length) throw new UserError(400, "a postcode zone needs at least one postcode", { field: "postcodes", code: "INVALID" });
    if (out.kind === "radius" && !out.radiusKm) throw new UserError(400, "a radius zone needs radiusKm", { field: "radiusKm", code: "INVALID" });
  }
  if (!Object.keys(out).length) throw new UserError(400, "nothing to change", { field: null, code: "INVALID" });
  return out;
}

// ---- reads --------------------------------------------------------------------------------------------

export const zoneView = (z: ZoneRow) => ({
  id: z.id, locationId: z.locationId, name: z.name, kind: z.kind, country: z.country, postcodes: z.postcodes, radiusKm: z.radiusKm === null ? null : Number(z.radiusKm),
  priceMinor: z.priceMinor.toString(), minOrderMinor: z.minOrderMinor?.toString() ?? null, position: z.position, active: z.active, version: z.version,
});

export async function localDeliveryOf(db: Queryable, orgId: string, locationId: string) {
  const [loc] = await db.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, locationId)));
  if (!loc) throw new UserError(404, "location not found", { field: "id", code: "NOT_FOUND" });
  const [settings] = await db.select().from(localDeliverySettings).where(and(eq(localDeliverySettings.orgId, orgId), eq(localDeliverySettings.locationId, locationId)));
  const zones = await db.select().from(localDeliveryZones).where(and(eq(localDeliveryZones.orgId, orgId), eq(localDeliveryZones.locationId, locationId))).orderBy(asc(localDeliveryZones.position), asc(localDeliveryZones.id));
  return {
    locationId, locationName: loc.name,
    settings: { enabled: settings?.enabled ?? false, instructions: settings?.instructions ?? "", latitude: settings?.latitude ?? null, longitude: settings?.longitude ?? null, version: settings?.version ?? 0 },
    zones: zones.map(zoneView),
  };
}

// ---- matching a zone to an address, and offering it at checkout ----------------------------------------------------

export const postcodeMatches = (list: string[], postcode: string): boolean => {
  const code = normalizePostcode(postcode);
  return list.some((entry) => (entry.endsWith("*") ? code.startsWith(entry.slice(0, -1)) : code === entry));
};

export type DeliveryAddressLike = { countryCode: string; zip?: string | null } | null;

const zoneFields = allColumns(localDeliveryZones);
const settingsFields = allColumns(localDeliverySettings);
const locationFields = allColumns(locations);
type Packed = (string | null)[];
// The active zones of a country whose location delivers and ships online orders, with that location and its settings, in offer order.
const zonesOfCountry = prepared<[orgId: string, country: string], { zone: Packed; settings: Packed; location: Packed }>("local_delivery_zones_of_country", sql`
  select ${packRow(zoneFields)} as zone, ${packRow(settingsFields)} as settings, ${packRow(locationFields)} as location
  from base.cm__local_delivery_zones
  join base.cm__local_delivery_settings on cm__local_delivery_settings.org_id = cm__local_delivery_zones.org_id
    and cm__local_delivery_settings.location_id = cm__local_delivery_zones.location_id
  join base.cm__locations on cm__locations.org_id = cm__local_delivery_zones.org_id and cm__locations.id = cm__local_delivery_zones.location_id
  where cm__local_delivery_zones.org_id = $1 and cm__local_delivery_zones.active = true and cm__local_delivery_settings.enabled = true
    and cm__locations.active = true and cm__locations.fulfills_online_orders = true and cm__local_delivery_zones.country = $2
  order by cm__local_delivery_zones.position asc, cm__local_delivery_zones.id asc`);

/** The zones (with their location) that cover an address, in the order they are offered. */
export async function coveringZones(db: Queryable, orgId: string, address: DeliveryAddressLike) {
  if (!address?.zip?.trim()) return [];
  const rows = (await zonesOfCountry(db, orgId, address.countryCode.toUpperCase())).map((r) => ({
    zone: unpackRow(zoneFields, r.zone), settings: unpackRow(settingsFields, r.settings), location: unpackRow(locationFields, r.location),
  }));
  if (!rows.length) return [];
  let here: Awaited<ReturnType<ReturnType<typeof geocoder>["locate"]>> | undefined;
  const covering = [];
  for (const r of rows) {
    if (r.zone.kind === "postcodes") {
      if (postcodeMatches(r.zone.postcodes, address.zip)) covering.push(r);
      continue;
    }
    if (r.settings.latitude === null || r.settings.longitude === null || r.zone.radiusKm === null) continue;
    if (here === undefined) here = await geocoder().locate({ country: address.countryCode, postcode: address.zip });
    if (here && distanceKm({ lat: r.settings.latitude, lng: r.settings.longitude }, here) <= Number(r.zone.radiusKm)) covering.push(r);
  }
  return covering;
}

/**
 * Whether a local delivery zone still covers the address the shopper gave at the payment page. The cart offered the zone for the postcode it priced;
 * Stripe collects the address again, so an order that chose the zone is checked against the address it was paid for.
 */
export async function zoneCoversAddress(db: Queryable, orgId: string, zoneId: string, address: { country?: string | null; postal_code?: string | null } | null | undefined): Promise<boolean> {
  if (!address?.country) return false;
  const zones = await coveringZones(db, orgId, { countryCode: address.country, zip: address.postal_code ?? null });
  return zones.some((z) => z.zone.id === zoneId);
}

/** The rates the pricing engine is given for local delivery (appended to its `pickup` list: they are offered whatever the shipping zones say). */
export async function localDeliveryRates(db: Queryable, orgId: string, address: DeliveryAddressLike): Promise<EngineRate[]> {
  return (await coveringZones(db, orgId, address)).map(({ zone, location }) => ({
    id: localRateId(zone.id), name: `Local delivery: ${zone.name}${location.name ? ` (${location.name})` : ""}`, kind: "flat" as const, amountMinor: zone.priceMinor,
    position: 1000 + zone.position, minSubtotalMinor: zone.minOrderMinor,
  }));
}

// ---- writes -------------------------------------------------------------------------------------------------------

async function lockLocation(tx: Tx, orgId: string, id: string) {
  const [loc] = await tx.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, id))).for("update");
  if (!loc) throw new UserError(404, "location not found", { field: "id", code: "NOT_FOUND" });
  return loc;
}

async function announce(tx: Tx, orgId: string, locationId: string) {
  const view = await localDeliveryOf(tx, orgId, locationId);
  await queueEvent(tx, orgId, "local_delivery/update", { location_id: locationId, enabled: view.settings.enabled, instructions: view.settings.instructions, zones: view.zones });
  return view;
}

export async function setLocalDeliverySettings(tx: Tx, orgId: string, locationId: string, input: SettingsInput) {
  await lockLocation(tx, orgId, locationId);
  const [current] = await tx.select().from(localDeliverySettings).where(and(eq(localDeliverySettings.orgId, orgId), eq(localDeliverySettings.locationId, locationId)));
  const next = { enabled: current?.enabled ?? false, instructions: current?.instructions ?? "", latitude: current?.latitude ?? null, longitude: current?.longitude ?? null, ...input };
  if (next.enabled) {
    const radius = await tx.select({ id: localDeliveryZones.id }).from(localDeliveryZones).where(and(eq(localDeliveryZones.orgId, orgId), eq(localDeliveryZones.locationId, locationId), eq(localDeliveryZones.kind, "radius"), eq(localDeliveryZones.active, true)));
    if (radius.length && (next.latitude === null || next.longitude === null)) throw new UserError(409, "a radius zone needs the location's latitude and longitude", { field: "latitude", code: "INVALID" });
  }
  await tx.insert(localDeliverySettings).values({ orgId, locationId, ...next }).onConflictDoUpdate({
    target: [localDeliverySettings.orgId, localDeliverySettings.locationId], set: { ...next, version: sql`${localDeliverySettings.version} + 1` },
  });
  return announce(tx, orgId, locationId);
}

export async function createZone(tx: Tx, orgId: string, locationId: string, input: ZoneInput) {
  await lockLocation(tx, orgId, locationId);
  const [row] = await tx.insert(localDeliveryZones).values({
    orgId, id: randomUUIDv7(), locationId, name: input.name!, kind: input.kind!, country: input.country!, postcodes: input.kind === "postcodes" ? input.postcodes! : [],
    radiusKm: input.kind === "radius" ? String(input.radiusKm) : null, priceMinor: input.priceMinor!, minOrderMinor: input.minOrderMinor ?? null, position: input.position ?? 0, active: input.active ?? true,
  }).returning();
  return { zone: zoneView(row), localDelivery: await announce(tx, orgId, locationId) };
}

export async function updateZone(tx: Tx, orgId: string, zoneId: string, expected: number | null, input: ZoneInput) {
  const [zone] = await tx.select().from(localDeliveryZones).where(and(eq(localDeliveryZones.orgId, orgId), eq(localDeliveryZones.id, zoneId))).for("update");
  if (!zone) throw new UserError(404, "zone not found", { field: "id", code: "NOT_FOUND" });
  if (expected !== null && zone.version !== expected) throw new UserError(409, `Version conflict. The current version is ${zone.version}`, { field: "expectedVersion", code: "INVALID" });
  const kind = input.kind ?? zone.kind;
  const postcodes = input.postcodes ?? zone.postcodes;
  const radius = input.radiusKm !== undefined ? input.radiusKm : zone.radiusKm === null ? null : Number(zone.radiusKm);
  if (kind === "postcodes" && !postcodes.length) throw new UserError(400, "a postcode zone needs at least one postcode", { field: "postcodes", code: "INVALID" });
  if (kind === "radius" && !radius) throw new UserError(400, "a radius zone needs radiusKm", { field: "radiusKm", code: "INVALID" });
  const [row] = await tx.update(localDeliveryZones).set({
    ...(input.name !== undefined ? { name: input.name } : {}), kind, ...(input.country !== undefined ? { country: input.country } : {}),
    postcodes: kind === "postcodes" ? postcodes : [], radiusKm: kind === "radius" ? String(radius) : null,
    ...(input.priceMinor !== undefined ? { priceMinor: input.priceMinor } : {}), ...(input.minOrderMinor !== undefined ? { minOrderMinor: input.minOrderMinor } : {}),
    ...(input.position !== undefined ? { position: input.position } : {}), ...(input.active !== undefined ? { active: input.active } : {}), version: sql`${localDeliveryZones.version} + 1`,
  }).where(and(eq(localDeliveryZones.orgId, orgId), eq(localDeliveryZones.id, zoneId))).returning();
  return { zone: zoneView(row), localDelivery: await announce(tx, orgId, zone.locationId) };
}

export async function deleteZone(tx: Tx, orgId: string, zoneId: string, expected: number | null) {
  const [zone] = await tx.select().from(localDeliveryZones).where(and(eq(localDeliveryZones.orgId, orgId), eq(localDeliveryZones.id, zoneId))).for("update");
  if (!zone) throw new UserError(404, "zone not found", { field: "id", code: "NOT_FOUND" });
  if (expected !== null && zone.version !== expected) throw new UserError(409, `Version conflict. The current version is ${zone.version}`, { field: "expectedVersion", code: "INVALID" });
  await tx.delete(localDeliveryZones).where(and(eq(localDeliveryZones.orgId, orgId), eq(localDeliveryZones.id, zoneId)));
  return { deleted: zoneId, localDelivery: await announce(tx, orgId, zone.locationId) };
}

// ---- the order ----------------------------------------------------------------------------------------------------------

/** What an order's chosen delivery option is, from the rate's id and kind: shipping, local delivery or pickup. */
export const shippingKindOf = (option: { id: string; kind: string }): "shipping" | "local_delivery" | "pickup" =>
  zoneIdOfRate(option.id) ? "local_delivery" : option.kind === "pickup" ? "pickup" : "shipping";

/** The delivery instructions of the location a local-delivery order is delivered from, or null. */
export async function deliveryInstructions(db: Queryable, orgId: string, locationId: string): Promise<string | null> {
  const [s] = await db.select({ instructions: localDeliverySettings.instructions, enabled: localDeliverySettings.enabled }).from(localDeliverySettings)
    .where(and(eq(localDeliverySettings.orgId, orgId), eq(localDeliverySettings.locationId, locationId)));
  return s?.enabled && s.instructions ? s.instructions : null;
}

/** The order's note when the zone's location could not take its stock (routeLocalDelivery left a fulfilment order where it was). */
export const LOCAL_DELIVERY_LEFT = "Local delivery: the zone's location could not take this order's stock, so it still ships from where the stock is";

/**
 * A new order that chose a local delivery zone is delivered from that zone's location. Its stock was reserved wherever the shop's priority put it, which may
 * be elsewhere: each fulfilment order not at the zone's location is moved there when that location holds the stock (never forced). Refusals are left as they
 * are: the order then ships from where the stock is, and the fulfilment order is still `LOCAL`.
 */
export async function routeLocalDelivery(tx: Tx, order: OrderRow, now: Date): Promise<{ moved: number; left: number }> {
  const zoneId = zoneIdOfRate((order.shippingMethod as { rateId?: string } | null)?.rateId);
  if (!zoneId) return { moved: 0, left: 0 };
  const [zone] = await tx.select().from(localDeliveryZones).where(and(eq(localDeliveryZones.orgId, order.orgId), eq(localDeliveryZones.id, zoneId)));
  if (!zone) return { moved: 0, left: 0 };
  const s = await readSnapshot(tx, order);
  let moved = 0;
  let left = 0;
  for (const fo of s.fos) {
    if (fo.locationId === zone.locationId || !foLineStates(s, fo.id).some((l) => l.remaining > 0)) continue;
    try {
      await tx.transaction((sp) => moveFulfillmentOrder(sp, order.orgId, fo.id, { newLocationId: zone.locationId, force: false }, "system: local delivery", now));
      moved++;
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      left++;
    }
  }
  return { moved, left };
}
