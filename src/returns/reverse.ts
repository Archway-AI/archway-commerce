import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { lockVariantUnderProduct, touchProduct } from "../admin/variants.ts";
import type { Queryable, Tx } from "../db/client.ts";
import {
  inventoryAdjustments, inventoryLevels, locations, returnDispositions, returnLines, returns, variants,
  type ReturnDispositionType,
} from "../db/schema.ts";
import { queueReverseDisposition } from "../events/reverse-disposition.ts";
import type { Actor } from "../governance/port.ts";
import { notifyBackInStock } from "../inventory/waitlist-notify.ts";
import { outstandingPackages } from "./packages.ts";
import { lockOrder } from "../orders/common.ts";
import { lineStates, type LineState } from "../orders/state.ts";
import {
  checkReturnAccess, loadReturn, presentReturn, queueReturnEvent, returnDetail, sameVersion, shippedReturnLines,
  type ItemQuantity, type ReturnLineRow,
} from "./store.ts";

export type DispositionInput = ItemQuantity & { dispositionType: ReturnDispositionType; locationId: string | null };
export type Disposition = DispositionInput & { id: string; createdAt: string; deliveryLineId: string | null };

export class DispositionError extends UserError {
  readonly index: number;
  readonly key: keyof DispositionInput;

  constructor(index: number, key: keyof DispositionInput, message: string, code = "INVALID") {
    const field = ["dispositionInputs", String(index), key === "returnLineItemId" ? "reverseFulfillmentOrderLineItemId" : key];
    super(code === "NOT_FOUND" ? 404 : 422, message, { field, code });
    this.index = index;
    this.key = key;
  }
}

function presentDisposition(row: typeof returnDispositions.$inferSelect): Disposition {
  const { id, returnLineItemId, deliveryLineId, quantity, dispositionType, locationId, createdAt } = row;
  return { id, returnLineItemId, deliveryLineId, quantity, dispositionType, locationId, createdAt: createdAt.toISOString() };
}

export async function dispositionsOf(db: Queryable, orgId: string, returnId: string) {
  const rows = await db.select({ disposition: returnDispositions }).from(returnDispositions)
    .innerJoin(returnLines, and(eq(returnLines.orgId, returnDispositions.orgId), eq(returnLines.id, returnDispositions.returnLineItemId)))
    .where(and(eq(returnDispositions.orgId, orgId), eq(returnLines.returnId, returnId)))
    .orderBy(asc(returnDispositions.createdAt), asc(returnDispositions.requestId), asc(returnDispositions.position));
  return rows.map(({ disposition }) => presentDisposition(disposition));
}

// The ledger key also includes the variant and location. Preserve references used by earlier staff restocks.
const movementId = (requestId: string, lineId: string): string => {
  const hex = createHash("sha256").update(`restock:${requestId}:${lineId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

type Restock = { line: ReturnLineRow; locationId: string; quantity: number };

// A line can be split across locations in one request. Combine entries for the
// same shelf and take the variant and level locks in a fixed order.
async function restock(tx: Tx, orgId: string, states: Map<string, LineState>, requestId: string, entries: Restock[]) {
  const totals = new Map<string, number>();
  const moves = entries.flatMap(({ line, locationId, quantity }) => {
    const { line: orderLine } = states.get(line.orderLineId)!;
    totals.set(line.id, (totals.get(line.id) ?? 0) + quantity);
    // Restore the bundle as it was sold, not the current kit definition.
    const parts = orderLine.components.length ? orderLine.components
      : orderLine.variantId ? [{ variantId: orderLine.variantId, quantity: 1 }] : null;
    if (!parts) throw new UserError(409, `"${orderLine.productTitle}" no longer has a variant to restock`);
    return parts.map(p => ({ line, locationId, variantId: p.variantId, units: quantity * p.quantity }));
  }).sort((a, b) => a.variantId.localeCompare(b.variantId) || a.locationId.localeCompare(b.locationId) || a.line.id.localeCompare(b.line.id));

  const touched = new Set<string>();
  const restocked: { variantId: string; locationId: string; delta: number }[] = [];
  for (const { line, variantId, locationId, units } of moves) {
    const variant = await lockVariantUnderProduct(tx, orgId, variantId);
    if (!variant.inventoryTracked) continue;
    const spot = { orgId, variantId, locationId };
    await tx.insert(inventoryLevels).values({ ...spot, allowOversell: variant.inventoryPolicy === "continue" }).onConflictDoNothing();
    const level = and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId));
    await tx.select().from(inventoryLevels).where(level).for("no key update");
    await tx.insert(inventoryAdjustments).values({
      ...spot, id: randomUUIDv7(), reason: "restock", refType: "return_line", refId: movementId(requestId, line.id), onHandDelta: units,
    });
    await tx.update(inventoryLevels).set({ onHand: sql`${inventoryLevels.onHand} + ${units}`, version: sql`${inventoryLevels.version} + 1` }).where(level);
    await tx.update(variants).set({ version: variant.version + 1 }).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
    touched.add(variant.productId);
    restocked.push({ variantId, locationId, delta: units });
  }
  await notifyBackInStock(tx, orgId, restocked);
  for (const [lineId, quantity] of totals) {
    await tx.update(returnLines).set({ restockedQuantity: sql`${returnLines.restockedQuantity} + ${quantity}` })
      .where(and(eq(returnLines.orgId, orgId), eq(returnLines.id, lineId)));
  }
  for (const productId of [...touched].sort()) await touchProduct(tx, orgId, productId);
}

async function applyDispositions(
  tx: Tx, orgId: string, id: string, expected: number, inputs: DispositionInput[], requestId: string,
  source: "staff" | "reverse", app?: Actor["app"],
) {
  const peek = await loadReturn(tx, orgId, id);
  const order = await lockOrder(tx, orgId, peek.orderId);
  const ret = await loadReturn(tx, orgId, id, true);
  sameVersion(ret, expected);
  if (ret.status !== "open") throw new UserError(409, "Only an open return can be disposed.", { code: "INVALID_STATE" });
  await checkReturnAccess(tx, orgId, order, app);
  if (!Array.isArray(inputs) || !inputs.length) throw new UserError(422, "Specify at least one item.", { code: "BLANK", field: "dispositionInputs" });
  const lines = await tx.select().from(returnLines)
    .where(and(eq(returnLines.orgId, orgId), eq(returnLines.returnId, id))).orderBy(asc(returnLines.id)).for("update");
  const byId = new Map(lines.map(line => [line.id, line]));
  const states = new Map((await lineStates(tx, orgId, order.id)).map(s => [s.line.id, s]));
  const previous = await dispositionsOf(tx, orgId, id);
  // A packed unit on this line can be inspected here. Units on another
  // return for the same order line are reserved for that return.
  const packed = await outstandingPackages(tx, orgId, order.id);
  const packages = Map.groupBy(packed, item => item.returnLineItemId);
  const reserved = new Map<string, number>();
  for (const item of packed) {
    reserved.set(item.orderLineId, (reserved.get(item.orderLineId) ?? 0) + item.quantity);
  }
  const orderLeft = new Map([...states].map(([key, state]) => [key, state.returnable]));
  // The counter includes earlier staff restocks for which no precise
  // disposition time or location was recorded. Count those units only once.
  const remaining = new Map(lines.map(line => [line.id, line.quantity - line.restockedQuantity]));
  for (const row of previous) {
    if (row.dispositionType !== "RESTOCKED") remaining.set(row.returnLineItemId, remaining.get(row.returnLineItemId)! - row.quantity);
  }
  const groups = new Map<string, string>();
  for (const line of lines) {
    if (line.fulfillmentId && !groups.has(line.fulfillmentId)) groups.set(line.fulfillmentId, line.id);
  }
  const shipments = groups.size ? await shippedReturnLines(tx, orgId, order.id) : [];
  const shipped = new Map(shipments.map(s => [`${s.fulfillmentId}:${s.orderLineId}`, s.quantity]));
  const locationsNeeded = [...new Set(inputs.flatMap(row => row.locationId ? [row.locationId] : []))];
  const places = locationsNeeded.length ? await tx.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.orgId, orgId), eq(locations.active, true), inArray(locations.id, locationsNeeded)))
    .orderBy(asc(locations.id)).for("share") : [];
  const active = new Set(places.map(place => place.id));
  const restocks = new Map<string, Restock>();
  const records: (typeof returnDispositions.$inferInsert)[] = [];
  for (const [position, row] of inputs.entries()) {
    const { returnLineItemId, dispositionType, quantity, locationId } = row;
    const line = byId.get(returnLineItemId);
    if (!line || (!line.fulfillmentId && source === "reverse")) {
      throw new DispositionError(position, "returnLineItemId", "Reverse fulfillment order line item not found.", "NOT_FOUND");
    }
    if (line.fulfillmentId && (shipped.get(`${line.fulfillmentId}:${line.orderLineId}`) ?? 0) < line.quantity) {
      throw new DispositionError(position, "returnLineItemId", "The fulfillment is no longer active.", "INVALID_STATE");
    }
    if (!["RESTOCKED", "NOT_RESTOCKED", "MISSING", "PROCESSING_REQUIRED"].includes(dispositionType)) {
      throw new DispositionError(position, "dispositionType", "Unknown disposition type.");
    }
    // A direct refund can already have put some of this order line back on the shelf.
    // Apply the order cap to every outcome, including missing or discarded items.
    const parcels = packages.get(line.id) ?? [];
    const own = parcels.reduce((total, item) => total + item.quantity, 0);
    const other = (reserved.get(line.orderLineId) ?? 0) - own;
    const lineLeft = remaining.get(line.id)!;
    const left = Math.min(lineLeft, Math.max(0, orderLeft.get(line.orderLineId)! - other));
    if (source === "staff" && line.restockedQuantity + quantity > line.receivedQuantity) {
      throw new UserError(409, `only ${Math.max(0, line.receivedQuantity - line.restockedQuantity)} more of this line can be restocked (${line.receivedQuantity} received, ${line.restockedQuantity} already restocked)`);
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > left) {
      if (source === "staff") throw new UserError(409, `only ${left} more of this line can be restocked`);
      throw new DispositionError(position, "quantity", `Quantity must be positive and cannot exceed the remaining quantity of ${left}.`);
    }
    remaining.set(line.id, lineLeft - quantity);
    orderLeft.set(line.orderLineId, orderLeft.get(line.orderLineId)! - quantity);
    if (locationId !== null && !active.has(locationId)) throw new DispositionError(position, "locationId", "Location not found.", "NOT_FOUND");
    if (dispositionType === "RESTOCKED") {
      if (!locationId) throw new DispositionError(position, "locationId", "A restock location is required.", "BLANK");
      const key = `${line.id}:${locationId}`;
      restocks.set(key, { line, locationId, quantity: (restocks.get(key)?.quantity ?? 0) + quantity });
    }
    if (line.fulfillmentId) {
      const append = (deliveryLineId: string | null, units: number) => records.push({
        orgId, id: randomUUIDv7(), requestId, position: records.length, returnLineItemId, deliveryLineId,
        quantity: units, dispositionType, locationId,
      });
      // Inspections are FIFO within a return line. Units received before
      // a package was created occupy the gaps between its numbered units.
      let cursor = line.quantity - lineLeft;
      const end = cursor + quantity;
      for (const item of parcels) {
        if (cursor >= end || item.unitOffset >= end) break;
        if (item.endOffset <= cursor) continue;
        if (cursor < item.unitOffset) {
          append(null, item.unitOffset - cursor);
          cursor = item.unitOffset;
        }
        const assigned = Math.min(end, item.endOffset) - cursor;
        append(item.id, assigned);
        item.quantity -= assigned;
        reserved.set(line.orderLineId, reserved.get(line.orderLineId)! - assigned);
        cursor += assigned;
      }
      if (cursor < end) append(null, end - cursor);
    }
  }
  if (restocks.size) await restock(tx, orgId, states, requestId, [...restocks.values()]);
  const added = records.length ? await tx.insert(returnDispositions).values(records).returning() : [];
  const current = added.sort((a, b) => a.position - b.position).map(presentDisposition);
  const events = Map.groupBy(current, row => groups.get(byId.get(row.returnLineItemId)!.fulfillmentId!)!);
  for (const [group, batch] of events) await queueReverseDisposition(tx, orgId, group, batch);
  await tx.update(returns).set({ updatedAt: sql`now()`, version: ret.version + 1 })
    .where(and(eq(returns.orgId, orgId), eq(returns.id, ret.id)));
  const detail = await returnDetail(tx, orgId, id);
  if (restocks.size) await queueReturnEvent(tx, orgId, "returns/restock", detail);
  return { return: presentReturn(detail), dispositions: [...previous, ...current] };
}

export function disposeReturn(
  tx: Tx, orgId: string, id: string, expected: number, inputs: DispositionInput[], requestId: string, app?: Actor["app"],
) {
  return applyDispositions(tx, orgId, id, expected, inputs, requestId, "reverse", app);
}

export async function restockReturn(tx: Tx, orgId: string, id: string, expected: number, items: ItemQuantity[], locationId: string | null, requestId: string) {
  if (!locationId) {
    const [place] = await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.orgId, orgId), eq(locations.active, true)))
      .orderBy(sql`${locations.isDefault} desc`, locations.id).limit(1);
    if (!place) throw new UserError(409, "The shop has no active location");
    locationId = place.id;
  }
  const inputs = items.map(item => ({ ...item, dispositionType: "RESTOCKED" as const, locationId }));
  const saved = await applyDispositions(tx, orgId, id, expected, inputs, requestId, "staff");
  return { return: saved.return };
}
