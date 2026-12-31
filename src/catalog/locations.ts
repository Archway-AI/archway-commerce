// A public address alone never opts a merchant into revealing quantities. Use the same public
// locations as UCP, narrowed to stores with a storefront-readable pickup promise.
import { and, eq, inArray, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import type { Ctx } from "../context.ts";
import { inventoryLevels as levels, metafieldDefinitions as definitions, metafields as fields, variants } from "../db/schema.ts";
import { geodesicMeters, publicLocations } from "../ucp/location.ts";
import { tickBatch } from "./loaders.ts";
import type { Variant } from "./port.ts";
import type { PageArgs } from "./resolvers.ts";

type Point = { latitude: number; longitude: number };
export type LocationArgs = PageArgs & { near?: Point | null; sortKey?: "CITY" | "DISTANCE" | "ID" | "NAME" | null };

let regions: Intl.DisplayNames | undefined;
const regionNames = () => (regions ??= new Intl.DisplayNames(["en"], { type: "region" }));

async function readPickupStores(ctx: Ctx) {
  const offers = await ctx.db.select({ id: fields.ownerId, time: fields.value }).from(fields)
    .innerJoin(definitions, and(eq(definitions.orgId, fields.orgId), eq(definitions.ownerType, fields.ownerType),
      eq(definitions.namespace, fields.namespace), eq(definitions.key, fields.key), eq(definitions.type, fields.type)))
    .where(and(eq(fields.orgId, ctx.orgId), eq(fields.ownerType, "LOCATION"), eq(fields.namespace, "storefront"),
      eq(fields.key, "pickup_time"), eq(fields.type, "single_line_text_field"), eq(definitions.storefrontAccess, true)));
  const times = new Map<string, string>();
  for (const { id, time } of offers) if (time.trim()) times.set(id, time.trim());
  const stores = times.size ? await publicLocations(ctx, [...times.keys()]) : [];
  return stores.map(({ id, name, address, geo }) => {
    // Keep the same public address projection as UCP. A location's internal phone number stays private.
    const { street_address: address1, extended_address: address2, address_locality: city, address_region: provinceCode,
      postal_code: zip, address_country: countryCode } = address;
    const country = countryCode && /^[A-Z]{2}$/.test(countryCode) ? regionNames().of(countryCode) : null;
    const locality = [city, [provinceCode, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const formatted = [address1, address2, locality, country].filter(Boolean);
    return { id, name, pickUpTime: times.get(id)!, geo, __typename: "Location",
      address: { address1, address2, city, provinceCode, zip, countryCode, country, formatted, ...geo } };
  });
}

export type PickupStore = Awaited<ReturnType<typeof readPickupStores>>[number];

type Stock = { tracked: boolean; canOversell: boolean; quantities: Map<string, number> };

function createPickup(ctx: Ctx) {
  const stores = readPickupStores(ctx);
  const orders = new Map<string, Promise<PickupStore[]>>();
  const stock = tickBatch<Stock>(async (ids) => {
    const locationIds = (await stores).map(l => l.id);
    const found = new Map<string, Stock>();
    if (!locationIds.length) return found;
    // One sparse read for every variant in this batch. A retail location need not ship online orders.
    const rows = await ctx.db.select({
      id: variants.id, tracked: variants.inventoryTracked, policy: variants.inventoryPolicy, location: levels.locationId,
      quantity: sql<number>`${levels.onHand}::bigint - ${levels.committed} - ${levels.reserved}`.mapWith(Number),
    }).from(variants).leftJoin(levels, and(eq(levels.orgId, variants.orgId), eq(levels.variantId, variants.id), inArray(levels.locationId, locationIds)))
      .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, ids)));
    for (const row of rows) {
      let item = found.get(row.id);
      if (!item) {
        item = { tracked: row.tracked, canOversell: row.policy === "continue", quantities: new Map() };
        found.set(row.id, item);
      }
      if (row.location && row.tracked) item.quantities.set(row.location, row.quantity);
    }
    return found;
  });
  return { stores, orders, stock };
}

const requests = new WeakMap<Ctx, ReturnType<typeof createPickup>>();
function pickup(ctx: Ctx) {
  let state = requests.get(ctx);
  if (!state) {
    state = createPickup(ctx);
    requests.set(ctx, state);
  }
  return state;
}

export async function pickupById(ctx: Ctx, id: string) {
  return (await pickup(ctx).stores).find(store => store.id === id) ?? null;
}

export function orderedStores(ctx: Ctx, args: LocationArgs) {
  const { near, reverse } = args;
  const key = args.sortKey ?? "ID";
  if (key === "DISTANCE" && !near) throw new GraphQLError("Sorting by distance requires near.", { extensions: { code: "BAD_REQUEST" } });
  if (near && (Math.abs(near.latitude) > 90 || Math.abs(near.longitude) > 180)) {
    throw new GraphQLError("Latitude must be between -90 and 90 and longitude between -180 and 180.", { extensions: { code: "BAD_REQUEST" } });
  }
  const { orders, stores } = pickup(ctx);
  const order = JSON.stringify([key, reverse, near?.latitude, near?.longitude]);
  let sorted = orders.get(order);
  if (!sorted) {
    sorted = stores.then(all => {
      const distances = new Map<string, number>();
      if (near && key === "DISTANCE") for (const l of all) {
        distances.set(l.id, l.geo ? geodesicMeters(near.latitude, near.longitude, l.geo.latitude, l.geo.longitude) : Infinity);
      }
      const list = [...all].sort((a, b) => {
        if (key === "ID") return a.id.localeCompare(b.id);
        if (key === "DISTANCE") {
          const delta = distances.get(a.id)! - distances.get(b.id)!;
          if (delta) return delta;
        }
        const city = key === "CITY" ? (a.address.city ?? "").localeCompare(b.address.city ?? "") : 0;
        return city || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
      });
      return reverse ? list.reverse() : list;
    });
    orders.set(order, sorted);
  }
  return sorted;
}

export async function availability(ctx: Ctx, variant: Variant, stores: PickupStore[]) {
  if (!stores.length) return [];
  const { stock } = pickup(ctx);
  const parts = variant.components.length ? variant.components : [{ variantId: variant.id, quantity: 1 }];
  const loaded = await Promise.all(parts.map(part => stock(part.variantId)));
  return stores.map(location => {
    let available = true;
    let quantityAvailable = Infinity;
    for (const [index, part] of parts.entries()) {
      const item = loaded[index];
      if (!item) { available = false; quantityAvailable = 0; break; }
      // A fixed bundle needs each stock-limited component in the same store, in whole kits.
      // An untracked or oversellable item can be sold even with no physical stock.
      const units = item.quantities.get(location.id) ?? 0;
      if (item.tracked && !item.canOversell && units < part.quantity) available = false;
      if (!variant.components.length) quantityAvailable = units;
      else if (item.tracked) quantityAvailable = Math.min(quantityAvailable, Math.floor(Math.max(0, units) / part.quantity));
    }
    return { available, quantityAvailable: Number.isFinite(quantityAvailable) ? quantityAvailable : 0, location, pickUpTime: location.pickUpTime };
  });
}
