// Inventory shipments (db/0896), shaped on Shopify's InventoryShipment: one transfer can be carried by several shipments, each with its own tracking.
//   create      a DRAFT of some of the transfer's quantity; a transfer's shipments may not carry more than its lines, so the quantity other open shipments carry counts;
//   ship        DRAFT -> IN_TRANSIT: the shipment's quantity leaves the origin's on hand and becomes the destination's `incoming` (reason movement_created, as
//               shipTransfer does); the transfer goes in transit when its first shipment ships;
//   receive     accepted units go to the destination's on hand, rejected ones leave its incoming and are written off, damaged and quality control units go to
//               those states of the level (src/inventory/receipt.ts); every unit received leaves incoming. PARTIALLY_RECEIVED until each line is accounted for.
// A shipment's receipts feed the transfer's own counters (damaged and quality control count as received), so cancelTransfer, which sends back what has not
// been received, stays right. The transfer is TRANSFERRED once every one of its lines is received or rejected in full. Each change queues `inventory_shipments/<verb>`.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { requireVersion } from "../admin/catalog.ts";
import { userError, WriteError } from "../admin/input.ts";
import { pgError } from "../checkout/db-errors.ts";
import type { Db, Tx } from "../db/client.ts";
import { inventoryShipmentLines, inventoryShipments, inventoryTransferLines, inventoryTransfers, outbox } from "../db/schema.ts";
import { lockLevels, move, queueLevelEvents, requireLocation, requireStocked } from "./ledger.ts";
import { moveUnavailableReceived } from "./receipt.ts";
import { bump, linesOf as transferLines, lockTransfer, queue as queueTransfer } from "./transfers.ts";
import type { shipmentCreateInput, shipmentReceiveInput, shipmentUpdateInput } from "./input.ts";

type Shipment = typeof inventoryShipments.$inferSelect;
type Line = typeof inventoryShipmentLines.$inferSelect;

export function shipmentView(s: Shipment, lines: Line[]) {
  return {
    id: s.id, transferId: s.transferId, version: s.version, barcode: s.barcode, status: s.status, trackingNumber: s.trackingNumber, trackingCompany: s.trackingCompany, trackingUrl: s.trackingUrl,
    estimatedArrivalAt: s.estimatedArrivalAt?.toISOString() ?? null, shippedAt: s.shippedAt?.toISOString() ?? null, receivedAt: s.receivedAt?.toISOString() ?? null,
    createdAt: s.createdAt.toISOString(), totalQuantity: lines.reduce((n, l) => n + l.quantity, 0),
    receivedQuantity: lines.reduce((n, l) => n + l.acceptedQuantity + l.rejectedQuantity + l.damagedQuantity + l.qualityControlQuantity, 0),
    lines: lines.map((l) => ({
      id: l.id, inventoryItemId: l.variantId, quantity: l.quantity, acceptedQuantity: l.acceptedQuantity, rejectedQuantity: l.rejectedQuantity,
      damagedQuantity: l.damagedQuantity, qualityControlQuantity: l.qualityControlQuantity,
    })),
  };
}

const settled = (l: Line) => l.acceptedQuantity + l.rejectedQuantity + l.damagedQuantity + l.qualityControlQuantity;

async function linesOf(tx: Tx | Db, orgId: string, shipmentId: string) {
  return tx.select().from(inventoryShipmentLines).where(and(eq(inventoryShipmentLines.orgId, orgId), eq(inventoryShipmentLines.shipmentId, shipmentId)))
    .orderBy(asc(inventoryShipmentLines.variantId));
}

async function queue(tx: Tx, orgId: string, verb: string, s: Shipment, lines: Line[]) {
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: `inventory_shipments/${verb}`, payload: shipmentView(s, lines) });
}

/** The shipment and its transfer, both locked (the transfer first, so two calls on one transfer take them in one order). */
async function lockShipment(tx: Tx, orgId: string, id: string) {
  const [found] = await tx.select({ transferId: inventoryShipments.transferId }).from(inventoryShipments).where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.id, id)));
  if (!found) throw new WriteError(404, "Shipment not found");
  const transfer = await lockTransfer(tx, orgId, found.transferId);
  const [shipment] = await tx.select().from(inventoryShipments).where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.id, id))).for("update");
  if (!shipment) throw new WriteError(404, "Shipment not found");
  return { transfer, shipment };
}

const OPEN_TRANSFER = ["draft", "in_transit", "in_progress"];
const BAD_TRANSFER = () => userError(409, ["id"], "Only a transfer that is not finished or canceled has shipments", "INVALID_TRANSFER_STATUS");

export async function draftedQuantities(tx: Tx, orgId: string, transferId: string) {
  const drafts = await tx.select({ variantId: inventoryShipmentLines.variantId, n: sql<number>`sum(${inventoryShipmentLines.quantity})::int` })
    .from(inventoryShipmentLines).innerJoin(inventoryShipments, and(eq(inventoryShipments.orgId, inventoryShipmentLines.orgId), eq(inventoryShipments.id, inventoryShipmentLines.shipmentId)))
    .where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.transferId, transferId), eq(inventoryShipments.status, "DRAFT")))
    .groupBy(inventoryShipmentLines.variantId);
  return new Map(drafts.map((c) => [c.variantId, c.n]));
}

function barcodeFailure(error: unknown): never {
  const cause = pgError(error);
  if (cause?.code === "23505" && cause.constraint === "cm__inventory_shipments_barcode_ux") {
    throw userError(409, ["barcode"], "Another shipment uses this barcode", "BARCODE_DUPLICATE");
  }
  throw error;
}

// The transfer lock serializes changes to the space shared by all its shipments.
async function checkCapacity(tx: Tx, orgId: string, transferId: string, requested: ReturnType<typeof shipmentCreateInput>["lines"], replaced: Line[]) {
  const lines = await transferLines(tx, orgId, transferId);
  const byVariant = new Map(lines.map((l) => [l.variantId, l]));
  // What has left the origin already (the transfer's shippedQuantity: shipped as a whole, or by its shipments) and what its draft shipments will carry, by item.
  const drafted = await draftedQuantities(tx, orgId, transferId);
  for (const line of replaced) drafted.set(line.variantId, (drafted.get(line.variantId) ?? 0) - line.quantity);
  for (const [i, l] of requested.entries()) {
    const line = byVariant.get(l.inventoryItemId);
    if (!line) throw userError(404, ["input", "lines", i, "inventoryItemId"], "The transfer does not carry that inventory item", "TRANSFER_LINE_ITEM_NOT_FOUND");
    const room = line.quantity - line.shippedQuantity - (drafted.get(l.inventoryItemId) ?? 0);
    if (l.quantity > room) throw userError(409, ["input", "lines", i, "quantity"], `Only ${Math.max(0, room)} units of the transfer are not on a shipment yet`, "INVALID_QUANTITY_TOO_HIGH");
  }
}

export async function updateShipment(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof shipmentUpdateInput>) {
  const { transfer, shipment } = await lockShipment(tx, orgId, id);
  requireVersion(expected, shipment.version);
  const current = await linesOf(tx, orgId, id);
  const patch: Partial<typeof inventoryShipments.$inferInsert> = {};
  let lines = current;
  switch (input.kind) {
    case "items": {
      if (shipment.status !== "DRAFT") throw userError(409, ["id"], "Only draft shipments can be repacked", "INVALID_SHIPMENT_STATUS");
      if (!OPEN_TRANSFER.includes(transfer.status)) throw BAD_TRANSFER();
      await requireStocked(tx, orgId, input.lines.map(line => line.inventoryItemId), ["lineItems"]);
      await checkCapacity(tx, orgId, transfer.id, input.lines, current);
      const existing = new Map(current.map(line => [line.variantId, line]));
      const added = [];
      for (const { inventoryItemId, quantity } of input.lines) {
        const line = existing.get(inventoryItemId);
        if (!line) {
          added.push({ orgId, shipmentId: id, id: randomUUIDv7(), variantId: inventoryItemId, quantity });
        } else if (quantity !== line.quantity) {
          await tx.update(inventoryShipmentLines).set({ quantity })
            .where(and(eq(inventoryShipmentLines.orgId, orgId), eq(inventoryShipmentLines.id, line.id)));
        }
        existing.delete(inventoryItemId);
      }
      if (added.length) await tx.insert(inventoryShipmentLines).values(added);
      if (existing.size) await tx.delete(inventoryShipmentLines).where(and(eq(inventoryShipmentLines.orgId, orgId),
        eq(inventoryShipmentLines.shipmentId, id), inArray(inventoryShipmentLines.variantId, [...existing.keys()])));
      lines = await linesOf(tx, orgId, id);
      break;
    }
    case "barcode":
      patch.barcode = input.barcode;
      break;
    case "tracking": {
      const { estimatedArrivalAt, ...tracking } = input.tracking;
      Object.assign(patch, tracking);
      if (estimatedArrivalAt !== undefined) patch.estimatedArrivalAt = estimatedArrivalAt === null ? null : new Date(estimatedArrivalAt);
      break;
    }
  }
  const [row] = await tx.update(inventoryShipments).set({ ...patch, updatedAt: new Date(), version: shipment.version + 1 })
    .where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.id, id))).returning().catch(barcodeFailure);
  await queue(tx, orgId, "update", row, lines);
  return { inventoryShipment: shipmentView(row, lines), userErrors: [] };
}

export async function deleteShipment(tx: Tx, orgId: string, id: string, expected: number) {
  const { shipment } = await lockShipment(tx, orgId, id);
  requireVersion(expected, shipment.version);
  if (shipment.status !== "DRAFT") throw userError(409, ["id"], "Only a draft shipment can be deleted", "INVALID_SHIPMENT_STATUS");
  await queue(tx, orgId, "delete", shipment, await linesOf(tx, orgId, id));
  await tx.delete(inventoryShipments).where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.id, id)));
  return { deletedInventoryShipmentId: id, userErrors: [] };
}

export async function createShipment(tx: Tx, orgId: string, transferId: string, input: ReturnType<typeof shipmentCreateInput>, expected?: number) {
  const t = await lockTransfer(tx, orgId, transferId);
  if (expected !== undefined) requireVersion(expected, t.version);
  if (!OPEN_TRANSFER.includes(t.status)) throw BAD_TRANSFER();
  await checkCapacity(tx, orgId, transferId, input.lines, []);
  const [s] = await tx.insert(inventoryShipments).values({
    orgId, id: randomUUIDv7(), transferId, barcode: input.barcode, trackingNumber: input.trackingNumber ?? null, trackingCompany: input.trackingCompany ?? null, trackingUrl: input.trackingUrl ?? null,
    estimatedArrivalAt: input.estimatedArrivalAt ? new Date(input.estimatedArrivalAt) : null,
  }).returning().catch(barcodeFailure);
  const rows = await tx.insert(inventoryShipmentLines).values(input.lines.map((l) => ({ orgId, id: randomUUIDv7(), shipmentId: s.id, variantId: l.inventoryItemId, quantity: l.quantity }))).returning();
  await queue(tx, orgId, "create", s, rows);
  return { inventoryShipment: shipmentView(s, rows), userErrors: [] };
}

/** DRAFT to IN_TRANSIT: the shipment's stock leaves the origin now and is counted as the destination's incoming. */
export async function shipShipment(tx: Tx, orgId: string, id: string, actor?: string, expected?: number) {
  const { transfer: t, shipment: s } = await lockShipment(tx, orgId, id);
  if (expected !== undefined) requireVersion(expected, s.version);
  if (s.status !== "DRAFT") throw userError(409, ["id"], "Only a draft shipment can be shipped", "INVALID_SHIPMENT_STATUS");
  if (!OPEN_TRANSFER.includes(t.status)) throw BAD_TRANSFER();
  const lines = await linesOf(tx, orgId, id);
  const byVariant = await requireStocked(tx, orgId, lines.map((l) => l.variantId), ["id"]);
  await requireLocation(tx, orgId, t.originLocationId, ["originLocationId"]);
  await requireLocation(tx, orgId, t.destinationLocationId, ["destinationLocationId"]);
  const places = lines.flatMap((l) => [{ variantId: l.variantId, locationId: t.originLocationId }, { variantId: l.variantId, locationId: t.destinationLocationId }]);
  const levels = await lockLevels(tx, orgId, places, byVariant);
  const transferLine = new Map((await transferLines(tx, orgId, t.id)).map((l) => [l.variantId, l]));
  for (const [i, l] of lines.entries()) {
    const ref = { refType: "shipment_line", refId: l.id, reason: "movement_created" as const, note: `transfer #T${t.number} shipment`, actor };
    await move(tx, orgId, levels, { ...ref, variantId: l.variantId, locationId: t.originLocationId, onHand: -l.quantity, transferHold: t.readyAt ? -l.quantity : 0, path: ["lines", i, "quantity"] });
    await move(tx, orgId, levels, { ...ref, variantId: l.variantId, locationId: t.destinationLocationId, incoming: l.quantity });
    const line = transferLine.get(l.variantId)!;
    await tx.update(inventoryTransferLines).set({ shippedQuantity: line.shippedQuantity + l.quantity })
      .where(and(eq(inventoryTransferLines.orgId, orgId), eq(inventoryTransferLines.id, line.id)));
  }
  const now = new Date();
  const [row] = await tx.update(inventoryShipments).set({ version: s.version + 1, status: "IN_TRANSIT", shippedAt: now, updatedAt: now }).where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.id, id))).returning();
  if (t.status === "draft") {
    const moved = await bump(tx, orgId, t, { status: "in_transit", shippedAt: now });
    await queueTransfer(tx, orgId, "ship", moved, await transferLines(tx, orgId, t.id));
  }
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  await queue(tx, orgId, "update", row, lines);
  return { inventoryShipment: shipmentView(row, lines), userErrors: [] };
}

/** Receives some or all of what the shipment carries. With no lines, every outstanding unit is accepted. */
export async function receiveShipment(tx: Tx, orgId: string, id: string, input: ReturnType<typeof shipmentReceiveInput>, actor?: string) {
  const { transfer: t, shipment: s } = await lockShipment(tx, orgId, id);
  if (s.status !== "IN_TRANSIT" && s.status !== "PARTIALLY_RECEIVED") throw userError(409, ["id"], "Only a shipment in transit can be received", "INVALID_SHIPMENT_STATUS");
  const lines = await linesOf(tx, orgId, id);
  const byId = new Map(lines.map((l) => [l.id, l]));
  const wanted = input.lines ?? lines.filter((l) => l.quantity > settled(l)).map((l) => ({ shipmentLineId: l.id, accepted: l.quantity - settled(l), rejected: 0, damaged: 0, qualityControl: 0 }));
  for (const [i, w] of wanted.entries()) {
    const l = byId.get(w.shipmentLineId);
    if (!l) throw userError(404, ["input", "lines", i, "shipmentLineId"], "The shipment line was not found", "SHIPMENT_LINE_ITEM_NOT_FOUND");
    const left = l.quantity - settled(l);
    if (w.accepted + w.rejected + w.damaged + w.qualityControl > left) throw userError(409, ["input", "lines", i], `Only ${left} units are still on their way`, "INVALID_QUANTITY_TOO_HIGH");
  }
  if (!wanted.length) throw userError(409, ["input", "lines"], "Nothing is on its way", "INVALID_QUANTITY_TOO_LOW");
  const byVariant = await requireStocked(tx, orgId, lines.map((l) => l.variantId), ["id"]);
  const places = wanted.map((w) => ({ variantId: byId.get(w.shipmentLineId)!.variantId, locationId: t.destinationLocationId }));
  const levels = await lockLevels(tx, orgId, places, byVariant);
  const transferLine = new Map((await transferLines(tx, orgId, t.id)).map((l) => [l.variantId, l]));
  // One receipt id for the whole call; accepted, rejected, damaged and quality control units each have their own reason or ref type, so no ledger key repeats.
  const receipt = randomUUIDv7();
  for (const [i, w] of wanted.entries()) {
    const l = byId.get(w.shipmentLineId)!;
    const at = { variantId: l.variantId, locationId: t.destinationLocationId, refId: receipt, actor, path: ["input", "lines", i] };
    const note = `transfer #T${t.number} shipment`;
    await move(tx, orgId, levels, { ...at, reason: "movement_received", refType: "shipment_receipt", onHand: w.accepted, incoming: -w.accepted, note });
    await move(tx, orgId, levels, { ...at, reason: "movement_received", refType: "shipment_receipt_rejected", incoming: -w.rejected, note: `${note} (rejected)` });
    await moveUnavailableReceived(tx, orgId, levels, { ...at, damaged: w.damaged, qualityControl: w.qualityControl, refType: "shipment_receipt", note });
    const next = {
      acceptedQuantity: l.acceptedQuantity + w.accepted, rejectedQuantity: l.rejectedQuantity + w.rejected,
      damagedQuantity: l.damagedQuantity + w.damaged, qualityControlQuantity: l.qualityControlQuantity + w.qualityControl,
    };
    await tx.update(inventoryShipmentLines).set(next).where(and(eq(inventoryShipmentLines.orgId, orgId), eq(inventoryShipmentLines.id, l.id)));
    byId.set(l.id, { ...l, ...next });
    // The transfer's counters: damaged and quality control units have arrived, so they are received (just not sellable).
    const line = transferLine.get(l.variantId)!;
    const moved = { receivedQuantity: line.receivedQuantity + w.accepted + w.damaged + w.qualityControl, rejectedQuantity: line.rejectedQuantity + w.rejected };
    await tx.update(inventoryTransferLines).set(moved).where(and(eq(inventoryTransferLines.orgId, orgId), eq(inventoryTransferLines.id, line.id)));
    transferLine.set(l.variantId, { ...line, ...moved });
  }
  const after = [...byId.values()].sort((a, b) => a.variantId.localeCompare(b.variantId));
  const done = after.every((l) => l.quantity === settled(l));
  const now = new Date();
  const [row] = await tx.update(inventoryShipments).set({ version: s.version + 1, status: done ? "RECEIVED" : "PARTIALLY_RECEIVED", receivedAt: done ? now : null, updatedAt: now })
    .where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.id, id))).returning();
  const finished = [...transferLine.values()].every((l) => l.receivedQuantity + l.rejectedQuantity === l.quantity);
  const moved = await bump(tx, orgId, t, { status: finished ? "transferred" : "in_progress", completedAt: finished ? now : null });
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  await queueTransfer(tx, orgId, "receive", moved, await transferLines(tx, orgId, t.id));
  await queue(tx, orgId, "receive", row, after);
  return { inventoryShipment: shipmentView(row, after), userErrors: [] };
}

export async function readShipments(db: Db, orgId: string, transferId: string) {
  const [t] = await db.select({ id: inventoryTransfers.id }).from(inventoryTransfers).where(and(eq(inventoryTransfers.orgId, orgId), eq(inventoryTransfers.id, transferId)));
  if (!t) throw new WriteError(404, "Transfer not found");
  const rows = await db.select().from(inventoryShipments).where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.transferId, transferId)))
    .orderBy(asc(inventoryShipments.createdAt), asc(inventoryShipments.id));
  const out = [];
  for (const s of rows) out.push(shipmentView(s, await linesOf(db, orgId, s.id)));
  return { inventoryShipments: out };
}
