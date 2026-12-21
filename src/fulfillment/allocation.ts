// Which location serves an order's stock. One rule, written down here and used where the stock is reserved (src/checkout/start.ts reserveStock):
//
//   1. Locations are ranked by `fulfillment_priority` (lower first), the default location first on a tie, then by id.
//   2. A variant's quantity comes whole from the first ranked location that has all of it free. If no location has it all, the ranked locations
//      are filled in turn, each giving what it has free, until the quantity is served.
//
// Rule 2 keeps an order in one parcel when it can be. The fulfilment orders of the order follow the stock that was committed
// (src/fulfillment/orders.ts), so the stock and the fulfilment order can never name two places.
import { sql } from "drizzle-orm";
import { locations } from "../db/schema.ts";

/** ORDER BY terms that rank locations (use with `.orderBy(...locationRank)`). */
export const locationRank = [sql`${locations.fulfillmentPriority} asc`, sql`${locations.isDefault} desc`, locations.id] as const;

/** The same ranking for rows already read. */
export function rankLocations<T extends { id: string; fulfillmentPriority: number; isDefault: boolean }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => a.fulfillmentPriority - b.fulfillmentPriority || Number(b.isDefault) - Number(a.isDefault) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export type FreeAt = { locationId: string; free: number };
export type Take = { locationId: string; quantity: number };

/** Splits `quantity` over locations (given in rank order) by the rule above. `short` is what no location could serve. */
export function planReservation(levels: FreeAt[], quantity: number): { takes: Take[]; short: number } {
  const whole = levels.find((l) => l.free >= quantity);
  if (whole) return { takes: quantity > 0 ? [{ locationId: whole.locationId, quantity }] : [], short: 0 };
  const takes: Take[] = [];
  let remaining = quantity;
  for (const level of levels) {
    if (remaining === 0) break;
    const take = Math.min(remaining, Math.max(0, level.free));
    if (take > 0) { takes.push({ locationId: level.locationId, quantity: take }); remaining -= take; }
  }
  return { takes, short: remaining };
}
