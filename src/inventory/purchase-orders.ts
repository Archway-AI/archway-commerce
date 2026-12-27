// Purchase orders: an order to one supplier for one destination location. Archway tracks receipts and closure separately from the Shopify DRAFT and ORDERED states:
//   draft               nothing has moved; the order can be edited or deleted;
//   order               each line's quantity becomes the destination's `incoming` (ledger reason movement_created);
//   receive             accepted units go from incoming to on hand (reason received), rejected ones leave incoming and are written off (movement_received);
//                       the order is `partially_received` until every unit is accepted or rejected, then `received`;
//   close               what is still incoming is released (movement_canceled). Allowed from ordered, partially received and received.
// Stock on order is therefore counted once, as incoming, exactly as transfers count stock in transit. Every move is a ledger row with the actor, and each
// change queues `purchase_orders/<verb>`.
//
// Cost: receiving accepted units at a cost in the shop's own currency sets the item's `cost_minor` to the weighted average of the units on hand now (every
// location, the unavailable states included, read before the receipt) at the old cost and the accepted units at the line's cost, rounded half up to the
// minor unit; with no old cost or no stock it is the line's cost. A cost in another currency is recorded on the order and leaves the item's cost alone (no FX).
import { randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { userError, WriteError } from "../admin/input.ts";
import { requireVersion } from "../admin/catalog.ts";
import type { Db, Tx } from "../db/client.ts";
import { outbox, products, purchaseOrderLines, purchaseOrders, shops, variants } from "../db/schema.ts";
import { money } from "../format.ts";
import { lockLevels, move, queueLevelEvents, requireLocation, requireStocked } from "./ledger.ts";
import { moveUnavailableReceived } from "./receipt.ts";
import { unitCostMinor } from "./purchase-orders-input.ts";
import type { purchaseOrderCreateInput, purchaseOrderReceiveInput, purchaseOrderUpdateInput } from "./purchase-orders-input.ts";

type PurchaseOrder = typeof purchaseOrders.$inferSelect;
type Line = typeof purchaseOrderLines.$inferSelect;
type LineView = Line & { productTitle: string; variantTitle: string; sku: string | null };

const STATUS = { draft: "DRAFT", ordered: "ORDERED", partially_received: "PARTIALLY_RECEIVED", received: "RECEIVED", closed: "CLOSED" } as const;
const BAD_STATUS = (what: string) => userError(409, ["id"], what, "INVALID_PURCHASE_ORDER_STATUS");

export function purchaseOrderView(po: PurchaseOrder, lines: LineView[]) {
  const cost = lines.reduce((sum, l) => sum + BigInt(l.quantity) * l.unitCostMinor, 0n);
  return {
    id: po.id, name: `#PO${po.number}`, number: po.number, status: STATUS[po.status],
    supplier: { name: po.supplierName, email: po.supplierEmail, phone: po.supplierPhone },
    destinationLocationId: po.destinationLocationId, currencyCode: po.currency, referenceNumber: po.referenceNumber, paymentTerms: po.paymentTerms,
    expectedDate: po.expectedDate, note: po.note, tags: po.tags,
    lineItems: lines.map((l) => ({
      id: l.id, inventoryItemId: l.variantId, productTitle: l.productTitle, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity,
      receivedQuantity: l.receivedQuantity, rejectedQuantity: l.rejectedQuantity, unitCost: money(l.unitCostMinor, po.currency),
    })),
    totals: { quantity: lines.reduce((n, l) => n + l.quantity, 0), received: lines.reduce((n, l) => n + l.receivedQuantity, 0), cost: money(cost, po.currency) },
    orderedAt: po.orderedAt?.toISOString() ?? null, closedAt: po.closedAt?.toISOString() ?? null, createdAt: po.createdAt.toISOString(), version: po.version,
  };
}

/** The lines of some orders with their item's names, in a fixed order: product, variant, then id. */
async function linesOf(db: Db | Tx, orgId: string, ids: string[]) {
  const rows = ids.length ? await db.select({ line: purchaseOrderLines, productTitle: products.title, variantTitle: variants.title, sku: variants.sku }).from(purchaseOrderLines)
    .innerJoin(variants, and(eq(variants.orgId, purchaseOrderLines.orgId), eq(variants.id, purchaseOrderLines.variantId)))
    .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
    .where(and(eq(purchaseOrderLines.orgId, orgId), inArray(purchaseOrderLines.purchaseOrderId, ids)))
    .orderBy(asc(products.title), asc(variants.title), asc(purchaseOrderLines.id)) : [];
  const byOrder = new Map<string, LineView[]>();
  for (const r of rows) byOrder.set(r.line.purchaseOrderId, [...(byOrder.get(r.line.purchaseOrderId) ?? []), { ...r.line, productTitle: r.productTitle, variantTitle: r.variantTitle, sku: r.sku }]);
  return byOrder;
}

async function viewOf(db: Db | Tx, orgId: string, po: PurchaseOrder) {
  return purchaseOrderView(po, (await linesOf(db, orgId, [po.id])).get(po.id) ?? []);
}

async function lockOrder(tx: Tx, orgId: string, id: string) {
  const [po] = await tx.select().from(purchaseOrders).where(and(eq(purchaseOrders.orgId, orgId), eq(purchaseOrders.id, id))).for("update");
  if (!po) throw new WriteError(404, "Purchase order not found");
  return po;
}

/** The event: a flat summary (the full order is one GET away). */
async function queue(tx: Tx, orgId: string, verb: string, po: PurchaseOrder, view: ReturnType<typeof purchaseOrderView>) {
  await tx.insert(outbox).values({
    orgId, id: randomUUIDv7(), topic: `purchase_orders/${verb}`,
    payload: {
      id: po.id, name: view.name, number: po.number, status: view.status, version: po.version, supplierName: po.supplierName, destinationLocationId: po.destinationLocationId,
      currencyCode: po.currency, expectedDate: po.expectedDate, lineItems: view.lineItems.length, totalQuantity: view.totals.quantity, receivedQuantity: view.totals.received,
    },
  });
}

async function bump(tx: Tx, orgId: string, po: PurchaseOrder, set: Partial<PurchaseOrder>) {
  const [row] = await tx.update(purchaseOrders).set({ ...set, version: po.version + 1 })
    .where(and(eq(purchaseOrders.orgId, orgId), eq(purchaseOrders.id, po.id))).returning();
  return row;
}

type NewLine = { inventoryItemId: string; quantity: number; unitCost: string };

/** The destination is an active location and every item exists, is tracked and is not a bundle; what is wrong is a userError naming the field. */
async function checkPlaces(tx: Tx, orgId: string, locationId: string, items: { inventoryItemId: string }[]) {
  await requireLocation(tx, orgId, locationId, ["input", "destinationLocationId"]);
  for (const [i, l] of items.entries()) await requireStocked(tx, orgId, [l.inventoryItemId], ["input", "lineItems", i, "inventoryItemId"]);
}

const lineRows = (orgId: string, poId: string, currency: string, items: NewLine[]) => items.map((l, i) => ({
  orgId, id: randomUUIDv7(), purchaseOrderId: poId, variantId: l.inventoryItemId, quantity: l.quantity,
  unitCostMinor: unitCostMinor(l.unitCost, currency, ["input", "lineItems", i, "unitCost", "amount"]),
}));

export async function createPurchaseOrder(tx: Tx, orgId: string, input: ReturnType<typeof purchaseOrderCreateInput>) {
  await checkPlaces(tx, orgId, input.destinationLocationId, input.lineItems);
  // The shop row serialises numbering: two creates cannot take the same number.
  await tx.select({ id: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("update");
  const [{ n }] = await tx.select({ n: sql<number>`coalesce(max(${purchaseOrders.number}), 1000) + 1` }).from(purchaseOrders).where(eq(purchaseOrders.orgId, orgId));
  const [po] = await tx.insert(purchaseOrders).values({
    orgId, id: randomUUIDv7(), number: n, supplierName: input.supplier.name.trim(), supplierEmail: input.supplier.email ?? null, supplierPhone: input.supplier.phone ?? null,
    destinationLocationId: input.destinationLocationId, currency: input.currencyCode, referenceNumber: input.referenceNumber ?? null, paymentTerms: input.paymentTerms ?? null,
    expectedDate: input.expectedDate ?? null, note: input.note ?? null, tags: input.tags ?? [],
  }).returning();
  await tx.insert(purchaseOrderLines).values(lineRows(orgId, po.id, po.currency, input.lineItems));
  const view = await viewOf(tx, orgId, po);
  await queue(tx, orgId, "create", po, view);
  return { purchaseOrder: view, userErrors: [] };
}

export async function updatePurchaseOrder(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof purchaseOrderUpdateInput>) {
  const po = await lockOrder(tx, orgId, id);
  requireVersion(expected, po.version);
  if (po.status !== "draft") throw BAD_STATUS("Only a draft purchase order can be edited");
  const destination = input.destinationLocationId ?? po.destinationLocationId;
  const currency = input.currencyCode ?? po.currency;
  await checkPlaces(tx, orgId, destination, input.lineItems ?? []);
  if (input.lineItems) {
    await tx.delete(purchaseOrderLines).where(and(eq(purchaseOrderLines.orgId, orgId), eq(purchaseOrderLines.purchaseOrderId, id)));
    await tx.insert(purchaseOrderLines).values(lineRows(orgId, id, currency, input.lineItems));
  }
  const row = await bump(tx, orgId, po, {
    supplierName: input.supplier?.name.trim(), supplierEmail: input.supplier ? input.supplier.email ?? null : undefined, supplierPhone: input.supplier ? input.supplier.phone ?? null : undefined,
    destinationLocationId: destination, currency, referenceNumber: input.referenceNumber, paymentTerms: input.paymentTerms, expectedDate: input.expectedDate, note: input.note, tags: input.tags,
  });
  const view = await viewOf(tx, orgId, row);
  await queue(tx, orgId, "update", row, view);
  return { purchaseOrder: view, userErrors: [] };
}

/** Draft to ordered: every line's quantity becomes incoming at the destination. The place and the items are checked again: they may have changed since the draft. */
export async function orderPurchaseOrder(tx: Tx, orgId: string, id: string, expected: number | undefined, actor?: string) {
  const po = await lockOrder(tx, orgId, id);
  if (expected !== undefined) requireVersion(expected, po.version);
  if (po.status !== "draft") throw BAD_STATUS("Only a draft purchase order can be ordered");
  const lines = [...(await linesOf(tx, orgId, [id])).get(id) ?? []];
  const byVariant = await requireStocked(tx, orgId, lines.map((l) => l.variantId), ["id"]);
  await requireLocation(tx, orgId, po.destinationLocationId, ["destinationLocationId"]);
  const places = lines.map((l) => ({ variantId: l.variantId, locationId: po.destinationLocationId }));
  const levels = await lockLevels(tx, orgId, places, byVariant);
  for (const l of lines) {
    await move(tx, orgId, levels, {
      variantId: l.variantId, locationId: po.destinationLocationId, reason: "movement_created", refType: "purchase_order_line", refId: l.id, incoming: l.quantity,
      note: `purchase order #PO${po.number}`, actor,
    });
  }
  const row = await bump(tx, orgId, po, { status: "ordered", orderedAt: new Date() });
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  const view = await viewOf(tx, orgId, row);
  await queue(tx, orgId, "order", row, view);
  return { purchaseOrder: view, userErrors: [] };
}

/** The new cost of an item: see the file's header. All BigInt, so the rounding is exact. */
export const averageCost = (unitsOnHand: number, oldCost: bigint | null, accepted: number, lineCost: bigint) => {
  const units = BigInt(Math.max(0, unitsOnHand));
  if (oldCost === null || units === 0n) return lineCost;
  const total = units + BigInt(accepted);
  return (units * oldCost + BigInt(accepted) * lineCost + total / 2n) / total;
};

/** The inventory policy of each variant, tracked or not: receiving and closing must work on what was ordered even if the item changed since. */
async function variantPolicies(tx: Tx, orgId: string, variantIds: string[]) {
  const unique = [...new Set(variantIds)];
  const rows = unique.length ? await tx.select({ id: variants.id, inventoryPolicy: variants.inventoryPolicy }).from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, unique))) : [];
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Receives some or all of what is on its way. With no lineItems, every outstanding unit is accepted. Done when no line has a unit left to account for.
 * `receiptId` (the governance request) is the ledger's reference for the whole call, so one call cannot count twice.
 */
export async function receivePurchaseOrder(tx: Tx, orgId: string, id: string, expected: number | undefined, input: ReturnType<typeof purchaseOrderReceiveInput>, receiptId: string, actor?: string) {
  const po = await lockOrder(tx, orgId, id);
  if (expected !== undefined) requireVersion(expected, po.version);
  if (po.status !== "ordered" && po.status !== "partially_received") throw BAD_STATUS("Only an ordered purchase order can be received");
  const lines = [...(await linesOf(tx, orgId, [id])).get(id) ?? []];
  const outstanding = (l: Line) => l.quantity - l.receivedQuantity - l.rejectedQuantity;
  const wanted = input.lineItems ?? lines.filter((l) => outstanding(l) > 0).map((l) => ({ purchaseOrderLineItemId: l.id, quantity: outstanding(l), damaged: 0, qualityControl: 0, reason: "ACCEPTED" as const }));
  const byId = new Map(lines.map((l) => [l.id, l]));
  const left = new Map(lines.map((l) => [l.id, outstanding(l)]));
  for (const [i, w] of wanted.entries()) {
    const l = byId.get(w.purchaseOrderLineItemId);
    if (!l) throw userError(404, ["input", "lineItems", i, "purchaseOrderLineItemId"], "The purchase order line was not found", "PURCHASE_ORDER_LINE_ITEM_NOT_FOUND");
    const remaining = left.get(l.id)!;
    const total = w.quantity + w.damaged + w.qualityControl;
    if (total > remaining) throw userError(409, ["input", "lineItems", i, "quantity"], `Only ${remaining} units are still on their way`, "INVALID_QUANTITY_TOO_HIGH");
    left.set(l.id, remaining - total);
  }
  if (!wanted.length) throw userError(409, ["input", "lineItems"], "Nothing is on its way", "INVALID_QUANTITY_TOO_LOW");
  const accepting = wanted.filter((w) => (w.reason ?? "ACCEPTED") === "ACCEPTED" && w.quantity > 0);
  const variantIds = wanted.map((w) => byId.get(w.purchaseOrderLineItemId)!.variantId);
  // Stock that is already on its way is received even if the item stopped being tracked since it was ordered.
  const byVariant = await variantPolicies(tx, orgId, variantIds);
  // Items first, in id order (the order cm.inventory.set takes them), then their levels: two receipts of one item serialise on the item.
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const costed = po.currency === shop.currency ? accepting : [];
  const itemIds = [...new Set(costed.map((w) => byId.get(w.purchaseOrderLineItemId)!.variantId))].sort();
  const items = itemIds.length ? await tx.select().from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, itemIds))).orderBy(asc(variants.id)).for("update") : [];
  const places = wanted.map((w) => ({ variantId: byId.get(w.purchaseOrderLineItemId)!.variantId, locationId: po.destinationLocationId }));
  const levels = await lockLevels(tx, orgId, places, byVariant);
  // Units on hand now: Shopify's on_hand at every location, read before this receipt moves anything.
  const held = itemIds.length ? await tx.execute<{ id: string; units: string }>(sql`
    select variant_id as id, sum(on_hand + damaged + quality_control + safety_stock + other_unavailable)::text as units from base.cm__inventory_levels
    where org_id = ${orgId} and variant_id = any(${sql.param(itemIds)}::uuid[]) group by variant_id`) : { rows: [] };
  const unitsOf = new Map(held.rows.map((r) => [r.id, Number(r.units)]));
  for (const item of items) {
    const w = costed.find((x) => byId.get(x.purchaseOrderLineItemId)!.variantId === item.id)!;
    const l = byId.get(w.purchaseOrderLineItemId)!;
    await tx.update(variants).set({ costMinor: averageCost(unitsOf.get(item.id) ?? 0, item.costMinor, w.quantity, l.unitCostMinor), version: item.version + 1 })
      .where(and(eq(variants.orgId, orgId), eq(variants.id, item.id)));
  }
  for (const [i, w] of wanted.entries()) {
    const l = byId.get(w.purchaseOrderLineItemId)!;
    const accepted = (w.reason ?? "ACCEPTED") === "ACCEPTED";
    await move(tx, orgId, levels, {
      variantId: l.variantId, locationId: po.destinationLocationId, reason: accepted ? "received" : "movement_received", refType: "purchase_order_receipt", refId: receiptId,
      onHand: accepted ? w.quantity : 0, incoming: -w.quantity, note: `purchase order #PO${po.number}${accepted ? "" : " (rejected)"}`, actor, path: ["input", "lineItems", i, "quantity"],
    });
    await moveUnavailableReceived(tx, orgId, levels, {
      variantId: l.variantId, locationId: po.destinationLocationId, damaged: w.damaged, qualityControl: w.qualityControl, refType: "purchase_order_receipt", refId: receiptId,
      note: `purchase order #PO${po.number}`, actor, path: ["input", "lineItems", i, "quantity"],
    });
    // Damaged and quality control units have arrived, so they count as received; they just are not sellable.
    const next = { receivedQuantity: l.receivedQuantity + (accepted ? w.quantity : 0) + w.damaged + w.qualityControl, rejectedQuantity: l.rejectedQuantity + (accepted ? 0 : w.quantity) };
    await tx.update(purchaseOrderLines).set(next).where(and(eq(purchaseOrderLines.orgId, orgId), eq(purchaseOrderLines.id, l.id)));
    byId.set(l.id, { ...l, ...next });
  }
  const done = [...byId.values()].every((l) => outstanding(l) === 0);
  const row = await bump(tx, orgId, po, { status: done ? "received" : "partially_received" });
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  const view = await viewOf(tx, orgId, row);
  await queue(tx, orgId, "receive", row, view);
  return { purchaseOrder: view, userErrors: [] };
}

/** Stops the order: what has not been received or rejected is no longer coming, so it leaves the destination's incoming. A draft is deleted, not closed. */
export async function closePurchaseOrder(tx: Tx, orgId: string, id: string, expected: number | undefined, actor?: string) {
  const po = await lockOrder(tx, orgId, id);
  if (expected !== undefined) requireVersion(expected, po.version);
  if (po.status === "draft" || po.status === "closed") throw BAD_STATUS(`A purchase order that is ${po.status} cannot be closed`);
  const open = [...(await linesOf(tx, orgId, [id])).get(id) ?? []].filter((l) => l.quantity - l.receivedQuantity - l.rejectedQuantity > 0);
  const places = open.map((l) => ({ variantId: l.variantId, locationId: po.destinationLocationId }));
  const levels = open.length ? await lockLevels(tx, orgId, places, await variantPolicies(tx, orgId, open.map((l) => l.variantId))) : new Map();
  for (const l of open) {
    await move(tx, orgId, levels, {
      variantId: l.variantId, locationId: po.destinationLocationId, reason: "movement_canceled", refType: "purchase_order_line", refId: l.id,
      incoming: -(l.quantity - l.receivedQuantity - l.rejectedQuantity), note: `purchase order #PO${po.number} closed`, actor,
    });
  }
  const row = await bump(tx, orgId, po, { status: "closed", closedAt: new Date() });
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  const view = await viewOf(tx, orgId, row);
  await queue(tx, orgId, "close", row, view);
  return { purchaseOrder: view, userErrors: [] };
}

export async function deletePurchaseOrder(tx: Tx, orgId: string, id: string, expected: number) {
  const po = await lockOrder(tx, orgId, id);
  requireVersion(expected, po.version);
  if (po.status !== "draft") throw BAD_STATUS("Only a draft purchase order can be deleted");
  const view = await viewOf(tx, orgId, po);
  await tx.delete(purchaseOrders).where(and(eq(purchaseOrders.orgId, orgId), eq(purchaseOrders.id, id)));
  await queue(tx, orgId, "delete", po, view);
  return { deletedPurchaseOrderId: id, userErrors: [] };
}

/** Newest first. `after` is the number of the last order of the previous page (`pageInfo.nextCursor`). `q` matches the supplier, the reference and the number (#PO1001). */
export async function readPurchaseOrders(db: Db, orgId: string, query: Record<string, string>) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new WriteError(400, "limit must be a whole number of at least 1");
  const take = Math.min(limit, 250);
  const status = query.status ? (Object.entries(STATUS).find(([, v]) => v === query.status.toUpperCase())?.[0] as PurchaseOrder["status"] | undefined) : undefined;
  if (query.status && !status) throw new WriteError(400, `status must be one of ${Object.values(STATUS).join(", ")}`);
  const after = query.after === undefined ? undefined : Number(query.after);
  if (after !== undefined && !Number.isInteger(after)) throw new WriteError(400, "after must be a cursor from pageInfo.nextCursor");
  const q = query.q?.trim() ? `%${query.q.trim().replace(/^#/, "").replace(/[\\%_]/g, "\\$&")}%` : undefined;
  const rows = await db.select().from(purchaseOrders).where(and(
    eq(purchaseOrders.orgId, orgId), status ? eq(purchaseOrders.status, status) : undefined, after !== undefined ? lt(purchaseOrders.number, after) : undefined,
    q ? sql`(${purchaseOrders.supplierName} ilike ${q} or ${purchaseOrders.referenceNumber} ilike ${q} or 'PO' || ${purchaseOrders.number}::text ilike ${q})` : undefined,
  )).orderBy(desc(purchaseOrders.number)).limit(take + 1);
  const page = rows.slice(0, take);
  const lines = await linesOf(db, orgId, page.map((p) => p.id));
  return {
    purchaseOrders: page.map((p) => purchaseOrderView(p, lines.get(p.id) ?? [])),
    pageInfo: { nextCursor: rows.length > take ? String(page[page.length - 1].number) : null },
  };
}

export async function readPurchaseOrder(db: Db, orgId: string, id: string) {
  const [po] = await db.select().from(purchaseOrders).where(and(eq(purchaseOrders.orgId, orgId), eq(purchaseOrders.id, id)));
  if (!po) throw new WriteError(404, "Purchase order not found");
  return { purchaseOrder: await viewOf(db, orgId, po) };
}
