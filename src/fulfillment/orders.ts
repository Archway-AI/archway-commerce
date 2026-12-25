// Fulfilment orders as Shopify models them (FulfillmentOrder): one per location that has to ship part of an order, each with its own lines.
//
// Data shape. `cm__fulfillment_order_lines` holds the quantity of an order line assigned to a fulfilment order. Shipped units stay in that
// quantity; what is left is the quantity less the active fulfilments made from that fulfilment order. The order's committed stock (the
// ledger) says where its units physically are; the assignment follows it, so the two can only differ by an order edit that took units from
// another place than the assignment did, and `syncFulfillmentOrders` brings them together again.
//
// Status is derived, never set by hand (`deriveStatus`): the same inputs always give the same status, so every writer may call the sync.
//
//   cancelled   the order is cancelled
//   closed      nothing is left to ship from it
//   on_hold     a fulfilment hold is unreleased (src/fulfillment/holds.ts)
//   scheduled   fulfill_at is in the future
//   incomplete  a provider's shipment failed and nothing else has shipped from it
//   in_progress something shipped, something is left
//   open        otherwise
//
// `syncFulfillmentOrders` is idempotent and runs from every writer that touches an order's lines, fulfilments or stock. It creates the
// fulfilment orders when an order has none (placement), keeps the assignments equal to what the order says it has (edits), and writes statuses.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { prepared } from "../db/prepared.ts";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { fulfillmentHolds, fulfillmentOrderLines, fulfillmentOrders, locations, orderLines } from "../db/schema.ts";
import type { FulfillmentOrderRequestStatus, FulfillmentOrderStatus } from "../db/schema.ts";
import { gid } from "../format.ts";
import { queueEvent } from "../orders/common.ts";
import { cancelReleaseIds } from "../orders/stock.ts";
import type { OrderRow } from "../orders/common.ts";
import { rankLocations } from "./allocation.ts";
import { ensureGateHolds } from "./gate-holds.ts";

export type FoRow = typeof fulfillmentOrders.$inferSelect;
export type HoldRow = typeof fulfillmentHolds.$inferSelect;
type LineRow = typeof orderLines.$inferSelect;
type LocationRow = typeof locations.$inferSelect;
export type Assignments = Map<string, Map<string, number>>; // fulfilment order id (or location id in a plan) -> order line id -> quantity

const ACTIVE = ["pending", "open", "success"] as const;
/** The key under which fulfilled units that belong to no fulfilment order (an imported or older fulfilment) are counted. */
const NONE = "";

export const orderedOf = (l: Pick<LineRow, "quantity" | "editedQuantity">) => l.editedQuantity ?? l.quantity;

// ---- the pure parts -----------------------------------------------------------------------------

export type StatusInput = { orderCancelled: boolean; assigned: number; shipped: number; holds: number; fulfillAt: Date | null; failedShipment: boolean; closedByService?: boolean; now: Date };

/** A fulfilment service closed this fulfilment order as incomplete (services.ts closeFulfillmentOrder): it stays incomplete until fulfilled, cancelled, held or moved. */
const closedByService = (fo: Pick<FoRow, "status" | "requestStatus">) =>
  fo.status === "incomplete" && fo.requestStatus === "closed";

export function deriveStatus(i: StatusInput): FulfillmentOrderStatus {
  if (i.orderCancelled) return "cancelled";
  if (i.shipped >= i.assigned) return "closed";
  if (i.holds > 0) return "on_hold";
  if (i.fulfillAt && i.fulfillAt > i.now) return "scheduled";
  if (i.closedByService || (i.failedShipment && i.shipped === 0)) return "incomplete";
  return i.shipped > 0 ? "in_progress" : "open";
}

/**
 * What can be done to a fulfilment order in this status (Shopify's supportedActions, lower case). A fulfilment request narrows it (services.ts): while
 * a request is submitted the fulfilment order is the service's to answer, so it is neither moved nor fulfilled by hand; once accepted it is not moved.
 */
export function supportedActions(status: FulfillmentOrderStatus, requestStatus: FulfillmentOrderRequestStatus = "unsubmitted"): string[] {
  const actions = ((): string[] => {
    switch (status) {
      case "open": case "in_progress": case "incomplete": return ["create_fulfillment", "hold", "move"];
      case "scheduled": return ["hold", "move"];
      case "on_hold": return ["release_hold", "hold"];
      default: return [];
    }
  })();
  const pinned = requestStatus === "submitted" || requestStatus === "accepted" || requestStatus === "cancellation_requested" || requestStatus === "cancellation_rejected";
  return actions.filter((a) => !(a === "move" && pinned) && !(a === "create_fulfillment" && (requestStatus === "submitted" || requestStatus === "cancellation_requested")));
}

export type AllocLine = { id: string; quantity: number; variantId: string | null; components: { variantId: string; quantity: number; tracked: boolean }[] };
export type Pool = Map<string, { locationId: string; quantity: number }[]>; // variant -> committed stock by location, in rank order

/** The stock a line draws on: its variant, or a bundle's first tracked component (and how many of it one unit of the line uses). */
export function stockKey(line: Pick<AllocLine, "variantId" | "components">): { variantId: string; per: number } | null {
  if (line.components.length) {
    const part = line.components.find((c) => c.tracked);
    return part ? { variantId: part.variantId, per: part.quantity } : null;
  }
  return line.variantId ? { variantId: line.variantId, per: 1 } : null;
}

/**
 * Places `quantity` units of a line at the locations that hold its stock, in rank order, drawing the units off `pool`. Units no pool covers (an
 * untracked variant, a custom item, stock that is not there) go to `fallback`. Returns location -> units.
 */
export function placeUnits(line: AllocLine, quantity: number, pool: Pool, fallback: string): Map<string, number> {
  const out = new Map<string, number>();
  const key = stockKey(line);
  let left = quantity;
  for (const entry of key ? pool.get(key.variantId) ?? [] : []) {
    if (left === 0) break;
    const units = Math.min(left, Math.floor(entry.quantity / key!.per));
    if (units <= 0) continue;
    entry.quantity -= units * key!.per;
    out.set(entry.locationId, (out.get(entry.locationId) ?? 0) + units);
    left -= units;
  }
  if (left > 0) out.set(fallback, (out.get(fallback) ?? 0) + left);
  return out;
}

// ---- the snapshot --------------------------------------------------------------------------------

export type Snapshot = {
  order: OrderRow;
  lines: LineRow[];
  fos: FoRow[];
  locs: LocationRow[]; // ranked
  assigned: Assignments; // by fulfilment order
  shipped: Assignments; // active fulfilments' units, by fulfilment order (NONE for those with none)
  holds: Map<string, HoldRow[]>; // unreleased, by fulfilment order
  failed: Set<string>; // fulfilment orders with a failed provider shipment
  shipments: ShipmentRef[]; // the order's shipments (db/0893), in no particular order
};
/** An order's shipment as a fulfilment order binds to it. */
export type ShipmentRef = { id: string; groupKey: string; kind: "shipping" | "local_delivery" | "pickup" };

const bump = (m: Assignments, a: string, b: string, n: number) => {
  const inner = m.get(a) ?? new Map<string, number>();
  inner.set(b, (inner.get(b) ?? 0) + n);
  m.set(a, inner);
};
const sum = (m: Map<string, number> | undefined) => [...(m?.values() ?? [])].reduce((a, b) => a + b, 0);

const lineFields = allColumns(orderLines);
const orderFields = allColumns(fulfillmentOrders);
const holdFields = allColumns(fulfillmentHolds);
const locationFields = allColumns(locations);
type PackedSnapshot = {
  lines: (string | null)[][];
  orders: (string | null)[][];
  locations: (string | null)[][];
  holds: (string | null)[][];
  assignments: { fulfillmentOrderId: string; orderLineId: string; quantity: number }[];
  shipped: { fo: string | null; line: string; quantity: number }[];
  failed: { fo: string | null }[];
  cancelled: { line: string; quantity: number }[];
  shipments: ShipmentRef[];
};

// One snapshot for the order's lines, fulfilments, stock locations and cancellations.
// A failed refund only counts when the bank reversal followed release of the stock.
const snapshot = prepared<[orgId: string, orderId: string, active: readonly string[]], PackedSnapshot>(
  "fulfillment_snapshot", sql`
  with shipped as (
    select f.fulfillment_order_id as fo, l.order_line_id as line, sum(l.quantity)::int as quantity
    from base.cm__fulfillment_lines l join base.cm__fulfillments f on f.org_id = l.org_id and f.id = l.fulfillment_id
    where l.org_id = $1 and l.order_id = $2 and f.status = any($3::text[]) group by f.fulfillment_order_id, l.order_line_id
  ), cancelled as (
    select l.order_line_id as line, sum(l.quantity)::int as quantity
    from base.cm__refund_lines l join base.cm__refunds r on r.org_id = l.org_id and r.id = l.refund_id
    where l.org_id = $1 and l.order_id = $2 and l.restock_type = 'CANCEL' and (r.status <> 'failed' or exists (
      select 1 from base.cm__refund_plans p where p.org_id = l.org_id and p.request_id = l.refund_id and p.restocked
    )) group by l.order_line_id
  )
  select
    coalesce((select json_agg(${packRow(lineFields)} order by product_title, variant_title, id)
      from base.cm__order_lines where org_id = $1 and order_id = $2), '[]') as lines,
    coalesce((select json_agg(${packRow(orderFields)} order by created_at, id)
      from base.cm__fulfillment_orders where org_id = $1 and order_id = $2), '[]') as orders,
    coalesce((select json_agg(${packRow(locationFields)}) from base.cm__locations where org_id = $1), '[]') as locations,
    coalesce((select json_agg(${packRow(holdFields)}) from base.cm__fulfillment_holds
      where org_id = $1 and order_id = $2 and released_at is null), '[]') as holds,
    coalesce((select json_agg(json_build_object('fulfillmentOrderId', fulfillment_order_id, 'orderLineId', order_line_id, 'quantity', quantity))
      from base.cm__fulfillment_order_lines where org_id = $1 and order_id = $2), '[]') as assignments,
    coalesce((select json_agg(json_build_object('fo', fulfillment_order_id)) from base.cm__fulfillments
      where org_id = $1 and order_id = $2 and status = 'failure'), '[]') as failed,
    coalesce((select json_agg(s) from shipped s), '[]') as shipped,
    coalesce((select json_agg(c) from cancelled c), '[]') as cancelled,
    coalesce((select json_agg(json_build_object('id', id, 'groupKey', group_key, 'kind', kind))
      from base.cm__order_shipping_lines where org_id = $1 and order_id = $2), '[]') as shipments`);

export async function readSnapshot(db: Queryable, order: OrderRow): Promise<Snapshot> {
  const [data] = await snapshot(db, order.orgId, order.id, ACTIVE);
  const rawLines = data.lines.map((r) => unpackRow(lineFields, r));
  const fos = data.orders.map((r) => unpackRow(orderFields, r));
  const locs = data.locations.map((r) => unpackRow(locationFields, r));
  const holdRows = data.holds.map((r) => unpackRow(holdFields, r));
  const { assignments: foLines, shipped: shippedRows, failed: failedRows, cancelled: cancelRows, shipments } = data;
  const cancelledBy = new Map(cancelRows.map((r) => [r.line, r.quantity]));
  // The ordered count a fulfilment order is planned from is what is still to ship: edits and CANCEL refunds both take units off it.
  const lines = rawLines.map((l) => (cancelledBy.get(l.id) ? { ...l, editedQuantity: Math.max(0, orderedOf(l) - cancelledBy.get(l.id)!) } : l));
  const assigned: Assignments = new Map();
  for (const r of foLines) bump(assigned, r.fulfillmentOrderId, r.orderLineId, r.quantity);
  const shipped: Assignments = new Map();
  for (const r of shippedRows) bump(shipped, r.fo ?? NONE, r.line, r.quantity);
  const holds = new Map<string, HoldRow[]>();
  for (const h of holdRows) holds.set(h.fulfillmentOrderId, [...(holds.get(h.fulfillmentOrderId) ?? []), h]);
  return { order, lines, fos, locs: rankLocations(locs), assigned, shipped, holds, failed: new Set(failedRows.flatMap((r) => (r.fo ? [r.fo] : []))), shipments };
}

// The order's committed units by variant and location. Using a deduplicated `refs` CTE lets Postgres
// drive every branch through cm__inventory_adjustments_ref_ix (org_id, ref_type, ref_id) instead of a Seq Scan.
const committedByLocation = prepared<[orgId: string, orderId: string, releases: string[]], { variant_id: string; location_id: string; q: number }>("order_committed_by_location", sql`
  with refs(ref_type, ref_id) as (
    select 'order'::text, $2::uuid
    union
    select 'order_edit'::text, id from base.cm__order_edits where org_id = $1 and order_id = $2
    union
    select 'fulfillment'::text, id from base.cm__fulfillments where org_id = $1 and order_id = $2
    union
    select 'fulfillment_order_move'::text, id from base.cm__fulfillment_order_moves where org_id = $1 and order_id = $2
    union
    select 'return_exchange'::text, id from base.cm__return_exchange_lines where org_id = $1 and order_id = $2
    union
    select 'refund_line'::text, unnest($3::uuid[])
  )
  select a.variant_id, a.location_id, sum(a.committed_delta)::int as q
  from refs r
  join base.cm__inventory_adjustments a
    on a.org_id = $1 and a.ref_type = r.ref_type and a.ref_id = r.ref_id and a.committed_delta <> 0
  group by a.variant_id, a.location_id having sum(a.committed_delta) > 0`);

/** Where the order's committed stock sits now: variant -> locations in rank order with the units each holds for this order. */
export async function heldStock(db: Queryable, orgId: string, orderId: string, ranked: { id: string }[]): Promise<Pool> {
  // What a CANCEL refund already let go of leaves the order's holdings (src/orders/stock.ts).
  const rows = await committedByLocation(db, orgId, orderId, await cancelReleaseIds(db, orgId, orderId));
  const rank = new Map(ranked.map((l, i) => [l.id, i]));
  const pool: Pool = new Map();
  for (const r of rows) pool.set(r.variant_id, [...(pool.get(r.variant_id) ?? []), { locationId: r.location_id, quantity: r.q }]);
  for (const entries of pool.values()) entries.sort((a, b) => (rank.get(a.locationId) ?? 1e9) - (rank.get(b.locationId) ?? 1e9));
  return pool;
}

const allocLine = (l: LineRow, quantity: number): AllocLine => ({ id: l.id, quantity, variantId: l.variantId, components: l.components });

// ---- planning what the assignments should be ---------------------------------------------------------

export type Plan = { byLocation: Assignments }; // location id -> order line id -> quantity (the whole assignment, shipped units included)

/**
 * The assignment the order should have: what is there now (per fulfilment order's location), adjusted so every line's total is what it
 * ordered, less the units shipped outside any fulfilment order. More units are placed where the stock is; fewer are taken from the lowest
 * ranked location first, never below what that location already shipped.
 */
/** What each location has assigned, and what it has shipped, per line (a location id in place of a fulfilment order id). */
function byLocationOf(s: Snapshot, fallback: string): { byLocation: Assignments; shippedAt: Assignments; rank: Map<string, number> } {
  const rank = new Map(s.locs.map((l, i) => [l.id, i]));
  const locOf = new Map(s.fos.map((f) => [f.id, f.locationId]));
  const byLocation: Assignments = new Map();
  const shippedAt: Assignments = new Map();
  for (const [fo, m] of s.assigned) for (const [line, q] of m) bump(byLocation, locOf.get(fo) ?? fallback, line, q);
  for (const [fo, m] of s.shipped) for (const [line, q] of m) if (fo !== NONE) bump(shippedAt, locOf.get(fo) ?? fallback, line, q);
  return { byLocation, shippedAt, rank };
}

/** Where `excess` units of a line are taken from: the lowest ranked location first, never units that have shipped. location -> units. */
function cutsFor(lineId: string, excess: number, byLocation: Assignments, shippedAt: Assignments, rank: Map<string, number>): Map<string, number> {
  const cuts = new Map<string, number>();
  const lowestFirst = [...byLocation.keys()].sort((a, b) => (rank.get(b) ?? 0) - (rank.get(a) ?? 0));
  for (const loc of lowestFirst) {
    const free = (byLocation.get(loc)!.get(lineId) ?? 0) - (shippedAt.get(loc)?.get(lineId) ?? 0);
    const cut = Math.min(excess, Math.max(0, free));
    if (cut > 0) { cuts.set(loc, cut); excess -= cut; }
  }
  return cuts;
}

/**
 * Where taking `units` off an order line releases its units, by the line's own assignments (the same rule `planAssignments` cuts by), so the stock
 * let go of is the stock of the fulfilment order that loses the units. location -> units; fewer than asked when too few are unshipped.
 */
export function unitsReleasedAt(s: Snapshot, lineId: string, units: number): Map<string, number> {
  const { byLocation, shippedAt, rank } = byLocationOf(s, s.fos[0]?.locationId ?? "");
  return cutsFor(lineId, units, byLocation, shippedAt, rank);
}

/**
 * An exchange's replacement items ship on a fulfilment order of their own (db/0700 `return_id`), and so does each shipment of a split order
 * (db/0893 `shipment_group_key`): the order's own lines of each shipment and each return's lines are planned apart, each over the fulfilment
 * orders of its scope. The order's own lines of an order in one shipment have the scope { returnId: null, group: null }.
 */
export type Scope = { returnId: string | null; group: string | null };
const scopeKey = (scope: Scope) => `${scope.returnId ?? ""}|${scope.group ?? ""}`;
export const lineScope = (l: Pick<LineRow, "addedByReturnId" | "shipmentGroupKey">): Scope =>
  ({ returnId: l.addedByReturnId ?? null, group: l.addedByReturnId ? null : l.shipmentGroupKey ?? null });
export const foScope = (f: Pick<FoRow, "returnId" | "shipmentGroupKey">): Scope => ({ returnId: f.returnId ?? null, group: f.shipmentGroupKey ?? null });
export const sameScope = (a: Scope, b: Scope) => scopeKey(a) === scopeKey(b);
export const scopesOf = (s: Snapshot): Scope[] =>
  [...new Map([{ returnId: null, group: null }, ...s.lines.map(lineScope), ...s.fos.map(foScope)].map((scope) => [scopeKey(scope), scope])).values()];
const inScope = (s: Snapshot, scope: Scope): Snapshot => {
  const fos = s.fos.filter((f) => sameScope(foScope(f), scope));
  const ids = new Set(fos.map((f) => f.id));
  const only = (m: Assignments, keep: (k: string) => boolean): Assignments => new Map([...m].filter(([k]) => keep(k)));
  return { ...s, lines: s.lines.filter((l) => sameScope(lineScope(l), scope)), fos, assigned: only(s.assigned, (k) => ids.has(k)), shipped: only(s.shipped, (k) => ids.has(k) || k === NONE) };
};

/** The stock the order holds, less what the assignments of the other scopes still to ship will take from it. */
function heldWithout(s: Snapshot, held: Pool, scope: Scope): Pool {
  const pool: Pool = new Map([...held].map(([v, entries]) => [v, entries.map((e) => ({ ...e }))]));
  const lineOf = new Map(s.lines.map((l) => [l.id, l]));
  for (const fo of s.fos) {
    if (sameScope(foScope(fo), scope)) continue;
    for (const [lineId, q] of s.assigned.get(fo.id) ?? []) {
      const line = lineOf.get(lineId);
      const key = line && stockKey(allocLine(line, 0));
      if (!key) continue;
      const left = q - (s.shipped.get(fo.id)?.get(lineId) ?? 0);
      const entry = pool.get(key.variantId)?.find((e) => e.locationId === fo.locationId);
      if (entry && left > 0) entry.quantity = Math.max(0, entry.quantity - left * key.per);
    }
  }
  return pool;
}

export function planAssignments(s: Snapshot, held: Pool, fallback: string): Plan {
  const { byLocation, shippedAt, rank } = byLocationOf(s, fallback);
  const orphan = (lineId: string) => s.shipped.get(NONE)?.get(lineId) ?? 0;
  const additions: AllocLine[] = [];
  for (const line of s.lines) {
    const target = Math.max(0, orderedOf(line) - orphan(line.id));
    const have = [...byLocation.values()].reduce((n, m) => n + (m.get(line.id) ?? 0), 0);
    if (target > have) additions.push(allocLine(line, target - have));
    if (target < have) {
      for (const [loc, cut] of cutsFor(line.id, have - target, byLocation, shippedAt, rank)) {
        const m = byLocation.get(loc)!;
        m.set(line.id, m.get(line.id)! - cut);
      }
    }
  }

  // Only surviving assignments draw on the held stock before additions are placed.
  const pool: Pool = new Map([...held].map(([v, entries]) => [v, entries.map((e) => ({ ...e }))]));
  for (const line of s.lines) {
    const key = stockKey(allocLine(line, 0));
    if (!key) continue;
    for (const [loc, m] of byLocation) {
      const left = (m.get(line.id) ?? 0) - (shippedAt.get(loc)?.get(line.id) ?? 0);
      const entry = pool.get(key.variantId)?.find((e) => e.locationId === loc);
      if (entry && left > 0) entry.quantity = Math.max(0, entry.quantity - left * key.per);
    }
  }
  for (const line of additions) {
    for (const [loc, q] of placeUnits(line, line.quantity, pool, fallback)) bump(byLocation, loc, line.id, q);
  }
  for (const m of byLocation.values()) for (const [k, v] of m) if (v <= 0) m.delete(k);
  return { byLocation };
}

// ---- writing it ------------------------------------------------------------------------------------------

export const deliveryMethodOf = (order: Pick<OrderRow, "shippingMethod">): "SHIPPING" | "LOCAL" | "PICK_UP" => {
  const kind = (order.shippingMethod as { kind?: string } | null)?.kind;
  return kind === "local_delivery" ? "LOCAL" : kind === "pickup" ? "PICK_UP" : "SHIPPING";
};

type PackedFo = { fields: (string | null)[] };
const insertFo = prepared<[orgId: string, id: string, legacyId: string, orderId: string, locationId: string, returnId: string | null, deliveryMethod: FoRow["deliveryMethod"], now: Date,
  shippingLineId: string | null, shipmentGroupKey: string | null], PackedFo>(
  "insert_fulfillment_order", sql`
  insert into base.cm__fulfillment_orders (org_id, id, legacy_id, order_id, location_id, return_id, delivery_method, created_at, updated_at, shipping_line_id, shipment_group_key)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10) returning ${packRow(orderFields)} as fields`);
const setFoStatus = prepared<[orgId: string, id: string, status: FulfillmentOrderStatus, now: Date], PackedFo>("set_fulfillment_order_status", sql`
  update base.cm__fulfillment_orders set status = $3, updated_at = $4, version = version + 1
  where org_id = $1 and id = $2 returning ${packRow(orderFields)} as fields`);
const endFoStatus = prepared<[orgId: string, id: string, status: FulfillmentOrderStatus, now: Date], PackedFo>("end_fulfillment_order_status", sql`
  update base.cm__fulfillment_orders set status = $3, request_status = 'closed', updated_at = $4, version = version + 1
  where org_id = $1 and id = $2 returning ${packRow(orderFields)} as fields`);

const METHOD_OF_KIND = { shipping: "SHIPPING", local_delivery: "LOCAL", pickup: "PICK_UP" } as const;

/**
 * The shipment a fulfilment order of `scope` ships: the one of its group, or an order's only shipment for its own lines. An exchange's
 * fulfilment order ships no shipment of the order.
 */
export const shipmentOf = (shipments: readonly ShipmentRef[], scope: Scope): ShipmentRef | null =>
  scope.returnId ? null : scope.group ? shipments.find((m) => m.groupKey === scope.group) ?? null : shipments.length === 1 ? shipments[0] : null;

export async function insertFulfillmentOrder(tx: Tx, s: Pick<Snapshot, "order" | "shipments">, locationId: string, now: Date, scope: Scope = { returnId: null, group: null }): Promise<FoRow> {
  const { order } = s;
  const [legacyId] = await allocateLegacyIds(tx, order.orgId);
  const shipment = shipmentOf(s.shipments, scope);
  const method = shipment ? METHOD_OF_KIND[shipment.kind] : deliveryMethodOf(order);
  const [row] = await insertFo(tx, order.orgId, randomUUIDv7(), String(legacyId), order.id, locationId, scope.returnId, method, now, shipment?.id ?? null, scope.group);
  return unpackRow(orderFields, row.fields);
}

/** Of the shop's locations, the one an order ships from when nothing else decides: the default active one, else the first active one in rank order. */
function defaultOf<T extends { id: string; active: boolean; isDefault: boolean; fulfillmentPriority: number }>(all: T[]): string {
  const rows = rankLocations(all.filter((l) => l.active));
  const preferred = rows.find((l) => l.isDefault) ?? rows[0];
  if (!preferred) throw new Error("the shop has no location to ship from");
  return preferred.id;
}

export async function defaultLocation(db: Queryable, orgId: string): Promise<string> {
  return defaultOf(await db.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.active, true))));
}

/**
 * The snapshot readSnapshot would return after a sync that wrote an order's first fulfilment orders (`created`) and their lines (`want`, "fo|line"
 * -> quantity): nothing else of the snapshot changed. Ordered as readSnapshot orders them (created_at, then id; all were made at the same `now`).
 */
function withWritten(s: Snapshot, created: FoRow[], want: Map<string, number>): Snapshot {
  const assigned: Assignments = new Map();
  for (const [key, q] of want) {
    const [fo, line] = key.split("|");
    bump(assigned, fo, line, q);
  }
  const fos = [...created].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ...s, fos, assigned };
}

export type SyncResult ={ order: OrderRow; fulfillmentOrders: FoRow[]; created: FoRow[] };

/**
 * Makes the order's fulfilment orders what the order says they should be. The caller holds the order's lock. Runs when the order is placed,
 * after every change to its lines, stock or fulfilments, and before anything that works on a fulfilment order, so a path that forgot to
 * call it is put right by the next one.
 */
export async function syncFulfillmentOrders(tx: Tx, order: OrderRow, now: Date): Promise<SyncResult> {
  let s = await readSnapshot(tx, order);
  const hadNone = s.fos.length === 0;
  const created: FoRow[] = [];
  const cancelled = order.status === "cancelled";
  const ordered = s.lines.reduce((n, l) => n + orderedOf(l), 0);
  // A shop with no place to ship from has nothing to allocate to. An order with nothing left to ship still reconciles, so lines an edit
  // removed leave their fulfilment orders (the plan places nothing, so the location only names where the existing assignments sit).
  // The snapshot read every location of the shop in this transaction: the default is picked from it rather than read again.
  const fallback = cancelled ? null : ordered === 0 ? s.fos[0]?.locationId ?? null : (() => { try { return defaultOf(s.locs); } catch { return null; } })();
  if (fallback) {
    const held = await heldStock(tx, order.orgId, order.id, s.locs);
    const want = new Map<string, number>(); // "fo|line" -> quantity
    for (const scope of scopesOf(s)) {
      const part = inScope(s, scope);
      if (!part.lines.length && !part.fos.length) continue;
      const plan = planAssignments(part, heldWithout(s, held, scope), fallback);
      const foAt = new Map(part.fos.map((f) => [f.locationId, f]));
      for (const [loc, m] of plan.byLocation) {
        if (!m.size || foAt.has(loc)) continue;
        const fo = await insertFulfillmentOrder(tx, s, loc, now, scope);
        foAt.set(loc, fo);
        created.push(fo);
      }
      for (const [loc, m] of plan.byLocation) for (const [line, q] of m) want.set(`${foAt.get(loc)!.id}|${line}`, q);
    }
    const have = new Map<string, number>();
    for (const [fo, m] of s.assigned) for (const [line, q] of m) have.set(`${fo}|${line}`, q);
    // Every changed assignment in one upsert: each (fulfillment order, line) appears once in `want`, so no row is written twice by it.
    const upserts = [...want].filter(([key, q]) => have.get(key) !== q).map(([key, q]) => {
      const [fo, line] = key.split("|");
      return { orgId: order.orgId, fulfillmentOrderId: fo, orderId: order.id, orderLineId: line, quantity: q };
    });
    if (upserts.length) {
      await tx.insert(fulfillmentOrderLines).values(upserts)
        .onConflictDoUpdate({ target: [fulfillmentOrderLines.orgId, fulfillmentOrderLines.fulfillmentOrderId, fulfillmentOrderLines.orderLineId], set: { quantity: sql`excluded.quantity` } });
    }
    for (const key of have.keys()) {
      if (want.has(key)) continue;
      const [fo, line] = key.split("|");
      await tx.delete(fulfillmentOrderLines).where(and(eq(fulfillmentOrderLines.orgId, order.orgId), eq(fulfillmentOrderLines.fulfillmentOrderId, fo), eq(fulfillmentOrderLines.orderLineId, line)));
    }
    if (hadNone && !have.size) s = withWritten(s, created, want);
    else if (created.length || have.size !== want.size || [...want].some(([k, q]) => have.get(k) !== q)) s = await readSnapshot(tx, order);
  }
  const placed = await ensureGateHolds(tx, order, s, now);
  const fos: FoRow[] = [];
  for (const fo of s.fos.concat(created.filter((c) => !s.fos.some((f) => f.id === c.id)))) {
    const status = deriveStatus({
      orderCancelled: cancelled, assigned: sum(s.assigned.get(fo.id)), shipped: sum(s.shipped.get(fo.id)), holds: s.holds.get(fo.id)?.length ?? 0,
      fulfillAt: fo.fulfillAt, failedShipment: s.failed.has(fo.id), closedByService: closedByService(fo), now,
    });
    if (status === fo.status) { fos.push(fo); continue; }
    // A fulfilment order that closes or is cancelled closes its fulfilment request too (src/fulfillment/services.ts): it never shows submitted or accepted once done.
    const ended = (status === "closed" || status === "cancelled") && fo.requestStatus !== "unsubmitted";
    const [after] = await (ended ? endFoStatus : setFoStatus)(tx, order.orgId, fo.id, status, now);
    fos.push(unpackRow(orderFields, after.fields));
  }
  for (const fo of fos) {
    if (placed.includes(fo.id)) await queueEvent(tx, order.orgId, "fulfillment_orders/placed_on_hold", await fulfillmentOrderPayload(tx, s, fo));
  }
  // Placement: the first time an order has fulfilment orders, say so (Shopify's fulfillment_orders/order_routing_complete). The status updates
  // above are the only writes since `s`, and the payload takes the status from `fos[0]`.
  if (hadNone && fos.length) {
    await queueEvent(tx, order.orgId, "fulfillment_orders/order_routing_complete", await fulfillmentOrderPayload(tx, s, fos[0]));
  }
  return { order, fulfillmentOrders: fos, created: fos.filter(fo => created.some(c => c.id === fo.id)) };
}

// ---- reads -----------------------------------------------------------------------------------------------

export type FoLineState = { line: LineRow; assigned: number; shipped: number; remaining: number };

export function foLineStates(s: Snapshot, foId: string): FoLineState[] {
  const a = s.assigned.get(foId);
  const sh = s.shipped.get(foId);
  return s.lines.filter((l) => (a?.get(l.id) ?? 0) > 0).map((line) => {
    const assigned = a?.get(line.id) ?? 0;
    const shipped = Math.min(assigned, sh?.get(line.id) ?? 0);
    return { line, assigned, shipped, remaining: assigned - shipped };
  });
}

export const foGid = (fo: Pick<FoRow, "legacyId">) => gid("FulfillmentOrder", fo.legacyId);

/** A fulfilment order as the `fulfillment_orders/*` webhooks carry it (Shopify's FulfillmentOrder webhook shape; ours adds `fulfillmentOrderId`). */
export async function fulfillmentOrderPayload(db: Queryable, s: Snapshot, fo: FoRow, extra: Record<string, unknown> = {}) {
  const loc = s.locs.find((l) => l.id === fo.locationId);
  const status = fo.status;
  return {
    fulfillment_order: {
      id: Number(fo.legacyId), admin_graphql_api_id: foGid(fo), fulfillmentOrderId: fo.id, order_id: Number(s.order.legacyId),
      assigned_location_id: fo.locationId, assigned_location: loc ? { location_id: loc.id, name: loc.name } : null,
      request_status: fo.requestStatus, status, supported_actions: supportedActions(status, fo.requestStatus), fulfill_at: fo.fulfillAt?.toISOString() ?? null,
      delivery_method: { method_type: fo.deliveryMethod.toLowerCase() }, destination: s.order.shippingAddress ?? null,
      line_items: foLineStates(s, fo.id).map((l) => ({
        id: l.line.id, fulfillment_order_id: Number(fo.legacyId), quantity: l.assigned, line_item_id: l.line.id, variant_id: l.line.variantId,
        sku: l.line.sku, title: l.line.productTitle, fulfillable_quantity: l.remaining,
      })),
      fulfillment_holds: (s.holds.get(fo.id) ?? []).map(holdView),
      created_at: fo.createdAt.toISOString(), updated_at: fo.updatedAt.toISOString(), ...extra,
    },
  };
}

export const holdView = (h: HoldRow) => ({
  id: h.id, admin_graphql_api_id: gid("FulfillmentHold", h.legacyId), handle: h.handle, reason: h.reason.toUpperCase(), reason_notes: h.reasonNotes, external_id: h.externalId,
  held_by: h.heldBy, created_at: h.createdAt.toISOString(), released_at: h.releasedAt?.toISOString() ?? null,
});

type WireFo = {
  id: string | null; legacyId: bigint | null; locationId: string; returnId?: string | null; status: FulfillmentOrderStatus; fulfillAt: Date | null; deliveryMethod: string; createdAt: Date; version: number | null;
  /** db/0830. A planned fulfilment order has submitted nothing. */
  requestStatus?: FoRow["requestStatus"]; requestMessage?: string | null;
};

/** One fulfilment order as the admin API shows it (stored, or a planned one with null ids). */
export function wireFulfillmentOrder(s: Snapshot, fo: WireFo, lines: FoLineState[], holds: HoldRow[]) {
  const loc = s.locs.find((l) => l.id === fo.locationId);
  return {
    id: fo.id, legacyId: fo.legacyId?.toString() ?? null, admin_graphql_api_id: fo.legacyId === null ? null : gid("FulfillmentOrder", fo.legacyId), orderId: s.order.id,
    locationId: fo.locationId, returnId: fo.returnId ?? null, locationName: loc?.name ?? null, status: fo.status as string, supportedActions: supportedActions(fo.status, fo.requestStatus), deliveryMethod: fo.deliveryMethod,
    requestStatus: fo.requestStatus ?? "unsubmitted", requestMessage: fo.requestMessage ?? null,
    fulfillAt: fo.fulfillAt?.toISOString() ?? null, created: fo.createdAt.toISOString(), version: fo.version,
    holds: holds.map((h) => ({ id: h.id, handle: h.handle, reason: h.reason, reasonNotes: h.reasonNotes, externalId: h.externalId, heldBy: h.heldBy, created: h.createdAt.toISOString() })),
    lineItems: lines.map((l) => ({
      orderLineId: l.line.id, variantId: l.line.variantId, title: l.line.productTitle, variantTitle: l.line.variantTitle, sku: l.line.sku, requiresShipping: l.line.requiresShipping,
      totalQuantity: l.assigned, fulfilledQuantity: l.shipped, remainingQuantity: l.remaining,
    })),
  };
}

export const viewOf = (s: Snapshot, fo: FoRow) => wireFulfillmentOrder(s, fo, foLineStates(s, fo.id), s.holds.get(fo.id) ?? []);

/** The order's fulfilment orders for the admin API: stored ones, or, for an order nothing has touched yet, the ones the sync would make. */
/** An imported Shopify order is history: it has no fulfilment order to show, and nothing on it can be shipped or moved. */
export async function fulfillmentOrdersOf(db: Queryable, order: OrderRow) {
  if (order.source === "shopify") return [];
  const s = await readSnapshot(db, order);
  if (s.fos.length || order.status === "cancelled") return s.fos.map((fo) => viewOf(s, fo));
  const ordered = s.lines.reduce((n, l) => n + orderedOf(l), 0);
  if (!ordered) return [];
  let fallback: string;
  try { fallback = await defaultLocation(db, order.orgId); } catch { return []; }
  const plan = planAssignments(s, await heldStock(db, order.orgId, order.id, s.locs), fallback);
  return [...plan.byLocation].filter(([, m]) => m.size).map(([loc, m]) => {
    const lines = s.lines.filter((l) => m.has(l.id)).map((line) => ({ line, assigned: m.get(line.id)!, shipped: 0, remaining: m.get(line.id)! }));
    return wireFulfillmentOrder(s, { id: null, legacyId: null, locationId: loc, status: "open", fulfillAt: null, deliveryMethod: deliveryMethodOf(order), createdAt: order.createdAt, version: null }, lines, []);
  });
}

// ---- where the order's stock is, for the writers that take it ------------------------------------------------

/** The order's committed stock by variant and location (ranked), read the way the allocation sees it. */
export async function heldRanked(db: Queryable, orgId: string, orderId: string): Promise<Pool> {
  return heldStock(db, orgId, orderId, rankLocations(await db.select().from(locations).where(eq(locations.orgId, orgId))));
}

