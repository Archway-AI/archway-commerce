// Inventory transfers between two locations, shaped on Shopify's InventoryTransfer: DRAFT, READY_TO_SHIP, IN_TRANSIT, IN_PROGRESS (partly received), TRANSFERRED, CANCELED.
//   draft       nothing has moved; the transfer can be edited or deleted;
//   ready       lock the draft and reserve its line quantities at the origin;
//   ship        the quantity leaves the origin's on hand and becomes the destination's `incoming` (reason movement_created);
//   receive     accepted units go from the destination's incoming to its on hand, rejected ones leave its incoming and are written off (movement_received);
//   cancel      what has not been received goes back to the origin's on hand and leaves the destination's incoming (movement_canceled).
// Stock in transit is therefore counted once, as incoming at the destination. Every move is a ledger row; each change queues `inventory_transfers/<verb>`.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import { UserError, userError, WriteError } from "../admin/input.ts";
import type { Db, Tx } from "../db/client.ts";
import { inventoryShipments, inventoryTransferLines, inventoryTransfers, outbox, shops } from "../db/schema.ts";
import { requireVersion } from "../admin/catalog.ts";
import { lockLevels, move, queueLevelEvents, requireLocation, requireStocked } from "./ledger.ts";
import { moveUnavailableReceived } from "./receipt.ts";
import type { transferCreateInput, transferReceiveInput, transferUpdateInput } from "./input.ts";

type Transfer = typeof inventoryTransfers.$inferSelect;
type Line = typeof inventoryTransferLines.$inferSelect;

const STATUS = { draft: "DRAFT", in_transit: "IN_TRANSIT", in_progress: "IN_PROGRESS", transferred: "TRANSFERRED", canceled: "CANCELED" } as const;

export function transferView(t: Transfer, lines: Line[]) {
  return {
    id: t.id, name: `#T${t.number}`, number: t.number, status: t.status === "draft" && t.readyAt ? "READY_TO_SHIP" : STATUS[t.status], originLocationId: t.originLocationId, destinationLocationId: t.destinationLocationId,
    referenceName: t.referenceName, note: t.note, tags: t.tags, dateCreated: t.dateCreated.toISOString(), shippedAt: t.shippedAt?.toISOString() ?? null,
    completedAt: t.completedAt?.toISOString() ?? null, version: t.version,
    totalQuantity: lines.reduce((n, l) => n + l.quantity, 0), receivedQuantity: lines.reduce((n, l) => n + l.receivedQuantity, 0),
    lineItems: lines.map((l) => ({
      id: l.id, inventoryItemId: l.variantId, totalQuantity: l.quantity, shippedQuantity: l.shippedQuantity, receivedQuantity: l.receivedQuantity, rejectedQuantity: l.rejectedQuantity,
    })),
  };
}

export async function linesOf(tx: Tx | Db, orgId: string, transferId: string) {
  return tx.select().from(inventoryTransferLines).where(and(eq(inventoryTransferLines.orgId, orgId), eq(inventoryTransferLines.transferId, transferId)))
    .orderBy(asc(inventoryTransferLines.variantId));
}

export async function lockTransfer(tx: Tx, orgId: string, id: string) {
  const [t] = await tx.select().from(inventoryTransfers).where(and(eq(inventoryTransfers.orgId, orgId), eq(inventoryTransfers.id, id))).for("update");
  if (!t) throw new WriteError(404, "Transfer not found");
  return t;
}

export async function queue(tx: Tx, orgId: string, verb: string, t: Transfer, lines: Line[]) {
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: `inventory_transfers/${verb}`, payload: transferView(t, lines) });
}

export async function bump(tx: Tx, orgId: string, t: Transfer, set: Partial<Transfer>) {
  const [row] = await tx.update(inventoryTransfers).set({ ...set, version: t.version + 1 })
    .where(and(eq(inventoryTransfers.orgId, orgId), eq(inventoryTransfers.id, t.id))).returning();
  return row;
}

/** A transfer that has shipments is shipped, received and re-lined by them (src/inventory/shipments.ts), not as a whole. */
async function refuseIfShipments(tx: Tx, orgId: string, id: string, what: string) {
  const [open] = await tx.select({ id: inventoryShipments.id }).from(inventoryShipments)
    .where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.transferId, id), sql`${inventoryShipments.status} <> 'CANCELED'`)).limit(1);
  if (open) throw userError(409, ["id"], `This transfer has shipments; ${what} through them`, "INVALID_TRANSFER_STATUS");
}

// A shipment can be added without advancing the transfer version. Check this GraphQL precondition
// under the same transfer lock as createShipment, including when a delayed approval runs the write.
async function requireNoShipments(tx: Tx, orgId: string, transferId: string, code: "SHIPMENT_EXISTS" | "INVALID_STATE" | "TRANSFER_LOCATION_IMMUTABLE") {
  const s = inventoryShipments;
  const [shipment] = await tx.select({ id: s.id }).from(s).where(and(eq(s.orgId, orgId), eq(s.transferId, transferId))).limit(1);
  if (shipment) throw userError(409, ["id"], "The transfer has shipments", code);
}

async function checkLines(tx: Tx, orgId: string, originId: string, destinationId: string, items: { inventoryItemId: string; quantity: number }[]) {
  await requireLocation(tx, orgId, originId, ["input", "originLocationId"]);
  await requireLocation(tx, orgId, destinationId, ["input", "destinationLocationId"]);
  for (const [i, item] of items.entries()) await requireStocked(tx, orgId, [item.inventoryItemId], ["input", "lineItems", i, "inventoryItemId"]);
}

async function reserveLines(tx: Tx, orgId: string, t: Transfer, lines: Line[]) {
  if (!lines.length) throw userError(409, ["id"], "Add items before marking the transfer ready.", "ITEMS_EMPTY");
  const byVariant = await requireStocked(tx, orgId, lines.map(l => l.variantId), ["lineItems"]);
  const places = lines.map(l => ({ variantId: l.variantId, locationId: t.originLocationId, create: false }));
  const levels = await lockLevels(tx, orgId, places, byVariant);
  for (const [index, line] of lines.entries()) {
    const path = ["lineItems", index, "quantity"];
    if (!levels.has(line.variantId + "|" + t.originLocationId)) {
      throw userError(409, path, "Stock the item at the origin first.", "INVENTORY_STATE_NOT_ACTIVE");
    }
    await move(tx, orgId, levels, {
      variantId: line.variantId, locationId: t.originLocationId, transferHold: line.quantity, reason: "movement_created", path,
    });
  }
  await queueLevelEvents(tx, orgId, levels, levels.keys());
}

export async function markTransferReady(tx: Tx, orgId: string, id: string, expected: number) {
  const t = await lockTransfer(tx, orgId, id);
  requireVersion(expected, t.version);
  if (t.status !== "draft" || t.readyAt) throw userError(409, ["id"], "Only a draft can be marked ready.", "INVALID_TRANSFER_STATUS");
  await requireLocation(tx, orgId, t.originLocationId, ["originLocationId"]);
  await requireLocation(tx, orgId, t.destinationLocationId, ["destinationLocationId"]);
  const lines = await linesOf(tx, orgId, id);
  await reserveLines(tx, orgId, t, lines);
  const row = await bump(tx, orgId, t, { readyAt: new Date() });
  await queue(tx, orgId, "update", row, lines);
  return { inventoryTransfer: transferView(row, lines), userErrors: [] };
}

export async function createTransfer(tx: Tx, orgId: string, input: ReturnType<typeof transferCreateInput>, ready = false) {
  await checkLines(tx, orgId, input.originLocationId, input.destinationLocationId, input.lineItems);
  // The shop row serialises numbering: two creates cannot take the same number.
  await tx.select({ id: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("update");
  const [{ n }] = await tx.select({ n: sql<number>`coalesce(max(${inventoryTransfers.number}), 1000) + 1` }).from(inventoryTransfers).where(eq(inventoryTransfers.orgId, orgId));
  const [t] = await tx.insert(inventoryTransfers).values({
    orgId, id: randomUUIDv7(), number: n, readyAt: ready ? new Date() : null, originLocationId: input.originLocationId, destinationLocationId: input.destinationLocationId,
    referenceName: input.referenceName ?? null, note: input.note ?? null, tags: input.tags ?? [], dateCreated: input.dateCreated ? new Date(input.dateCreated) : undefined,
  }).returning();
  const lines = await tx.insert(inventoryTransferLines).values(input.lineItems.map((l) => ({
    orgId, id: randomUUIDv7(), transferId: t.id, variantId: l.inventoryItemId, quantity: l.quantity,
  }))).returning();
  if (ready) await reserveLines(tx, orgId, t, lines);
  await queue(tx, orgId, "create", t, lines);
  return { inventoryTransfer: transferView(t, lines), userErrors: [] };
}

export async function updateTransfer(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof transferUpdateInput>) {
  const t = await lockTransfer(tx, orgId, id);
  requireVersion(expected, t.version);
  if (t.status !== "draft" || t.readyAt) throw userError(409, ["id"], "Only a draft transfer can be edited", "INVALID_TRANSFER_STATUS");
  if (input.lineItems) await refuseIfShipments(tx, orgId, id, "change its lines");
  const origin = input.originLocationId ?? t.originLocationId;
  const destination = input.destinationLocationId ?? t.destinationLocationId;
  if (origin !== t.originLocationId || destination !== t.destinationLocationId) {
    await requireNoShipments(tx, orgId, id, "TRANSFER_LOCATION_IMMUTABLE");
  }
  if (origin === destination) throw userError(400, ["input", "destinationLocationId"], "The origin and destination must be different locations", "INVALID");
  const items = input.lineItems ?? (await linesOf(tx, orgId, id)).map((l) => ({ inventoryItemId: l.variantId, quantity: l.quantity }));
  await checkLines(tx, orgId, origin, destination, items);
  if (input.lineItems) {
    // Keep the identity of every retained draft line. A client may still hold its ID for a later removal.
    const l = inventoryTransferLines;
    await tx.delete(l).where(and(eq(l.orgId, orgId), eq(l.transferId, id), notInArray(l.variantId, input.lineItems.map(item => item.inventoryItemId))));
    await tx.insert(l).values(input.lineItems.map(item => ({
      orgId, id: randomUUIDv7(), transferId: id, variantId: item.inventoryItemId, quantity: item.quantity,
    }))).onConflictDoUpdate({
      target: [l.orgId, l.transferId, l.variantId], set: { quantity: sql`excluded.quantity` },
      setWhere: sql`${l.quantity} <> excluded.quantity`,
    });
  }
  const row = await bump(tx, orgId, t, {
    originLocationId: origin, destinationLocationId: destination, referenceName: input.referenceName === undefined ? undefined : input.referenceName,
    note: input.note === undefined ? undefined : input.note, tags: input.tags,
  });
  const lines = await linesOf(tx, orgId, id);
  await queue(tx, orgId, "update", row, lines);
  return { inventoryTransfer: transferView(row, lines), userErrors: [] };
}

/** Draft to in transit: the stock leaves the origin now and is counted as the destination's incoming. */
export async function shipTransfer(tx: Tx, orgId: string, id: string, expected: number | undefined, actor?: string) {
  const t = await lockTransfer(tx, orgId, id);
  if (expected !== undefined) requireVersion(expected, t.version);
  if (t.status !== "draft") throw userError(409, ["id"], "Only a draft transfer can be shipped", "INVALID_TRANSFER_STATUS");
  await refuseIfShipments(tx, orgId, id, "ship it");
  const lines = await linesOf(tx, orgId, id);
  const byVariant = await requireStocked(tx, orgId, lines.map((l) => l.variantId), ["id"]);
  await requireLocation(tx, orgId, t.originLocationId, ["originLocationId"]);
  await requireLocation(tx, orgId, t.destinationLocationId, ["destinationLocationId"]);
  const places = lines.flatMap((l) => [{ variantId: l.variantId, locationId: t.originLocationId }, { variantId: l.variantId, locationId: t.destinationLocationId }]);
  const levels = await lockLevels(tx, orgId, places, byVariant);
  for (const [i, l] of lines.entries()) {
    const ref = { refType: "transfer_line", refId: l.id, reason: "movement_created" as const, note: `transfer #T${t.number}`, actor };
    await move(tx, orgId, levels, { ...ref, variantId: l.variantId, locationId: t.originLocationId, onHand: -l.quantity, transferHold: t.readyAt ? -l.quantity : 0, path: ["lineItems", i, "quantity"] });
    await move(tx, orgId, levels, { ...ref, variantId: l.variantId, locationId: t.destinationLocationId, incoming: l.quantity });
    await tx.update(inventoryTransferLines).set({ shippedQuantity: l.quantity })
      .where(and(eq(inventoryTransferLines.orgId, orgId), eq(inventoryTransferLines.id, l.id)));
  }
  const row = await bump(tx, orgId, t, { status: "in_transit", shippedAt: new Date() });
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  const after = await linesOf(tx, orgId, id);
  await queue(tx, orgId, "ship", row, after);
  return { inventoryTransfer: transferView(row, after), userErrors: [] };
}

/** Receives some or all of what is on its way. With no lineItems, every outstanding unit is accepted. Done when nothing is outstanding. */
export async function receiveTransfer(tx: Tx, orgId: string, id: string, expected: number | undefined, input: ReturnType<typeof transferReceiveInput>, actor?: string) {
  const t = await lockTransfer(tx, orgId, id);
  if (expected !== undefined) requireVersion(expected, t.version);
  if (t.status !== "in_transit" && t.status !== "in_progress") throw userError(409, ["id"], "Only a transfer in transit can be received", "INVALID_TRANSFER_STATUS");
  await refuseIfShipments(tx, orgId, id, "receive it");
  const lines = await linesOf(tx, orgId, id);
  const outstanding = (l: Line) => l.shippedQuantity - l.receivedQuantity - l.rejectedQuantity;
  const wanted = input.lineItems ?? lines.filter((l) => outstanding(l) > 0).map((l) => ({ transferLineItemId: l.id, quantity: outstanding(l), damaged: 0, qualityControl: 0, reason: "ACCEPTED" as const }));
  const byId = new Map(lines.map((l) => [l.id, l]));
  for (const [i, w] of wanted.entries()) {
    const l = byId.get(w.transferLineItemId);
    if (!l) throw userError(404, ["input", "lineItems", i, "transferLineItemId"], "The transfer line was not found", "TRANSFER_LINE_ITEM_NOT_FOUND");
    if (w.quantity + w.damaged + w.qualityControl > outstanding(l)) throw userError(409, ["input", "lineItems", i, "quantity"], `Only ${outstanding(l)} units are still on their way`, "INVALID_QUANTITY_TOO_HIGH");
  }
  if (!wanted.length) throw userError(409, ["input", "lineItems"], "Nothing is on its way", "INVALID_QUANTITY_TOO_LOW");
  const byVariant = await requireStocked(tx, orgId, lines.map((l) => l.variantId), ["id"]);
  const places = wanted.map((w) => ({ variantId: byId.get(w.transferLineItemId)!.variantId, locationId: t.destinationLocationId }));
  const levels = await lockLevels(tx, orgId, places, byVariant);
  // One receipt id for the whole call: each (reason, receipt, variant, location) is one ledger row, so a call cannot count twice.
  const receipt = randomUUIDv7();
  for (const [i, w] of wanted.entries()) {
    const l = byId.get(w.transferLineItemId)!;
    const accepted = (w.reason ?? "ACCEPTED") === "ACCEPTED";
    await move(tx, orgId, levels, {
      variantId: l.variantId, locationId: t.destinationLocationId, reason: "movement_received", refType: "transfer_receipt", refId: receipt,
      onHand: accepted ? w.quantity : 0, incoming: -w.quantity, note: `transfer #T${t.number}${accepted ? "" : " (rejected)"}`, actor, path: ["input", "lineItems", i, "quantity"],
    });
    await moveUnavailableReceived(tx, orgId, levels, {
      variantId: l.variantId, locationId: t.destinationLocationId, damaged: w.damaged, qualityControl: w.qualityControl, refType: "transfer_receipt", refId: receipt,
      note: `transfer #T${t.number}`, actor, path: ["input", "lineItems", i, "quantity"],
    });
    // Damaged and quality control units have arrived, so they count as received; they just are not sellable.
    const next = { receivedQuantity: l.receivedQuantity + (accepted ? w.quantity : 0) + w.damaged + w.qualityControl, rejectedQuantity: l.rejectedQuantity + (accepted ? 0 : w.quantity) };
    await tx.update(inventoryTransferLines).set(next).where(and(eq(inventoryTransferLines.orgId, orgId), eq(inventoryTransferLines.id, l.id)));
    byId.set(l.id, { ...l, ...next });
  }
  const done = [...byId.values()].every((l) => outstanding(l) === 0);
  const row = await bump(tx, orgId, t, { status: done ? "transferred" : "in_progress", completedAt: done ? new Date() : null });
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  const after = await linesOf(tx, orgId, id);
  await queue(tx, orgId, "receive", row, after);
  return { inventoryTransfer: transferView(row, after), userErrors: [] };
}

/** A draft is just closed. A transfer on its way sends what has not been received back to the origin. */
export async function cancelTransfer(tx: Tx, orgId: string, id: string, expected: number | undefined, actor?: string, withoutShipments = false) {
  const t = await lockTransfer(tx, orgId, id);
  if (expected !== undefined) requireVersion(expected, t.version);
  if (withoutShipments) await requireNoShipments(tx, orgId, id, "SHIPMENT_EXISTS");
  if (t.status === "transferred" || t.status === "canceled") throw userError(409, ["id"], `A transfer that is ${t.status} cannot be canceled`, "INVALID_TRANSFER_STATUS");
  const lines = await linesOf(tx, orgId, id);
  const touched: string[] = [];
  let levels = new Map();
  if (t.status !== "draft" || t.readyAt) {
    const byVariant = await requireStocked(tx, orgId, lines.map((l) => l.variantId), ["id"]);
    const places = lines.flatMap(l => [
      { variantId: l.variantId, locationId: t.originLocationId },
      ...(l.shippedQuantity ? [{ variantId: l.variantId, locationId: t.destinationLocationId }] : []),
    ]);
    levels = await lockLevels(tx, orgId, places, byVariant);
    for (const l of lines) {
      const back = l.shippedQuantity - l.receivedQuantity - l.rejectedQuantity;
      const held = t.readyAt ? l.quantity - l.shippedQuantity : 0;
      if (back <= 0 && !held) continue;
      const ref = { refType: "transfer_line", refId: l.id, reason: "movement_canceled" as const, note: `transfer #T${t.number} canceled`, actor };
      if (back > 0) await move(tx, orgId, levels, { ...ref, variantId: l.variantId, locationId: t.destinationLocationId, incoming: -back });
      await move(tx, orgId, levels, { ...ref, variantId: l.variantId, locationId: t.originLocationId, onHand: back, transferHold: -held });
    }
    touched.push(...places.map((p) => `${p.variantId}|${p.locationId}`));
  }
  await tx.update(inventoryShipments).set({ status: "CANCELED", version: sql`${inventoryShipments.version} + 1`, updatedAt: new Date() })
    .where(and(eq(inventoryShipments.orgId, orgId), eq(inventoryShipments.transferId, id), sql`${inventoryShipments.status} in ('DRAFT', 'IN_TRANSIT', 'PARTIALLY_RECEIVED')`));
  const row = await bump(tx, orgId, t, { status: "canceled", completedAt: new Date() });
  await queueLevelEvents(tx, orgId, levels, touched);
  await queue(tx, orgId, "cancel", row, lines);
  return { inventoryTransfer: transferView(row, await linesOf(tx, orgId, id)), userErrors: [] };
}

export async function deleteTransfer(tx: Tx, orgId: string, id: string, expected: number, withoutShipments = false) {
  const t = await lockTransfer(tx, orgId, id);
  requireVersion(expected, t.version);
  if (withoutShipments) await requireNoShipments(tx, orgId, id, "INVALID_STATE");
  if ((t.status !== "draft" || t.readyAt) && t.status !== "canceled") throw userError(409, ["id"], "Only a draft or canceled transfer can be deleted", "INVALID_TRANSFER_STATUS");
  const lines = await linesOf(tx, orgId, id);
  await tx.delete(inventoryTransfers).where(and(eq(inventoryTransfers.orgId, orgId), eq(inventoryTransfers.id, id)));
  await queue(tx, orgId, "delete", t, lines);
  return { deletedInventoryTransferId: id, userErrors: [] };
}

function decodeTransferCursor(cursor: string): number {
  if (!/^[1-9]\d{0,9}$/.test(cursor)) {
    throw new UserError(400, "after must be a cursor from pageInfo.nextCursor", { field: "after" });
  }
  const n = Number(cursor);
  if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
    throw new UserError(400, "after must be a cursor from pageInfo.nextCursor", { field: "after" });
  }
  return n;
}

export async function readTransfers(db: Db, orgId: string, filter: { id?: string; status?: string; after?: string; limit?: number }) {
  const ready = filter.status?.toUpperCase() === "READY_TO_SHIP";
  const status = ready ? "draft" : filter.status ? (Object.entries(STATUS).find(([, v]) => v === filter.status?.toUpperCase())?.[0] as Transfer["status"] | undefined) : undefined;
  if (filter.status && !status) throw new WriteError(400, "status must be one of DRAFT, READY_TO_SHIP, IN_TRANSIT, IN_PROGRESS, TRANSFERRED, CANCELED");
  const after = filter.after !== undefined ? decodeTransferCursor(filter.after) : undefined;
  const limit = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.min(Math.max(Math.trunc(filter.limit), 1), 250) : 50;
  const rows = await db.select().from(inventoryTransfers).where(and(
    eq(inventoryTransfers.orgId, orgId),
    filter.id ? eq(inventoryTransfers.id, filter.id) : undefined,
    status ? eq(inventoryTransfers.status, status) : undefined,
    status !== "draft" ? undefined : ready ? sql`${inventoryTransfers.readyAt} is not null` : sql`${inventoryTransfers.readyAt} is null`,
    after !== undefined ? lt(inventoryTransfers.number, after) : undefined,
  )).orderBy(desc(inventoryTransfers.number)).limit(limit + 1);
  const hasNextPage = rows.length > limit;
  const page = hasNextPage ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  if (!page.length) {
    return { inventoryTransfers: [], pageInfo: { hasNextPage: false, nextCursor: null } };
  }
  const allLines = await db.select().from(inventoryTransferLines)
    .where(and(eq(inventoryTransferLines.orgId, orgId), inArray(inventoryTransferLines.transferId, page.map((t) => t.id))))
    .orderBy(asc(inventoryTransferLines.variantId));
  const byTransfer = Map.groupBy(allLines, (l) => l.transferId);
  return {
    inventoryTransfers: page.map((t) => transferView(t, byTransfer.get(t.id) ?? [])),
    pageInfo: {
      hasNextPage,
      nextCursor: hasNextPage && last ? String(last.number) : null,
    },
  };
}
