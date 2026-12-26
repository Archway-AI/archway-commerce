import { and, asc, eq, inArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { GraphQLError, isEnumType, type GraphQLResolveInfo } from "graphql";
import { userError } from "../admin/input.ts";
import {
  bundleComponents, inventoryShipmentLines, inventoryShipments, inventoryTransferLines, inventoryTransfers, locations, outbox, products, variants,
} from "../db/schema.ts";
import type { ActionName } from "../governance/actions.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { shipmentCreateInput, shipmentReceiveInput, shipmentUpdateInput, transferCreateInput, transferUpdateInput } from "../inventory/input.ts";
import { shipmentView } from "../inventory/shipments.ts";
import { transferView } from "../inventory/transfers.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, derivedLegacyId, isUuid, narrowDerivedId, parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { checkInputSize, paginate, paginateInSql, type PageArgs, type PageSort } from "./paging.ts";
import { findLocationByGid, inventoryItemNode, locationNode } from "./queries.ts";
import { evalSearch, matchId, matchText, parseSearchQuery, searchId, type CompareOp } from "./search.ts";
import { dateMatches, idMatches, searchInSql, tagMatches, textMatches } from "./sql-search.ts";

type Transfer = typeof inventoryTransfers.$inferSelect;
type Shipment = typeof inventoryShipments.$inferSelect;
type TransferReceipt = ReturnType<typeof transferView>;
type ShipmentReceipt = ReturnType<typeof shipmentView>;
type Variant = typeof variants.$inferSelect;
type Id = { id: string };
type Item = { inventoryItemId: string; quantity: number };
type Metadata = { tags?: string[] | null; note?: string | null; referenceName?: string | null };
type Create = Metadata & { originLocationId?: string | null; destinationLocationId?: string | null; lineItems: Item[]; dateCreated?: string | null };
type Edit = Metadata & { originId?: string | null; destinationId?: string | null };
type Tracking = { trackingNumber?: string | null; company?: string | null; trackingUrl?: string | null; arrivesAt?: string | null };
type ShipmentInput = { movementId: string; barcode?: string | null; lineItems: Item[]; trackingInput?: Tracking | null };
type Reason = "ACCEPTED" | "REJECTED" | "CANCELED";
type Receipt = Id & {
  lineItems?: { shipmentLineItemId: string; quantity: number; reason: Reason }[] | null;
  dateReceived?: string | null;
  bulkReceiveAction?: Reason | null;
};

export const transferQueryResolvers = {
  inventoryTransfer: (_: unknown, { id }: Id, ctx: AdminGraphqlCtx) => transfer(ctx, id),
  inventoryTransfers: (_: unknown, args: SearchPageArgs & { savedSearchId?: string | null }, ctx: AdminGraphqlCtx) => transferPage(ctx, args),
  inventoryShipment: (_: unknown, { id }: Id, ctx: AdminGraphqlCtx) => shipment(ctx, id),
  inventoryShipments: (_: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) => shipmentPage(ctx, args),
};

export const transferMutationResolvers = {
  inventoryTransferCreateAsReadyToShip: mutation("cm.inventory.transfer_ready", (ctx, { input }: { input: Create }) => create(ctx, input)),
  inventoryTransferMarkAsReadyToShip: mutation("cm.inventory.transfer_ready", async (ctx, { id }: Id) => {
    const row = await target(ctx, id);
    if (row.status !== "draft" || row.readyAt) throw userError(409, ["id"], "Only a draft can be marked ready.", "INVALID_TRANSFER_STATUS");
    return { id: row.id, expectedVersion: row.version };
  }),
  inventoryTransferCreate: mutation("cm.inventory.transfer_create", (ctx, { input }: { input: Create }) => create(ctx, input)),
  inventoryTransferDuplicate: mutation("cm.inventory.transfer_create", (ctx, { id }: Id) => duplicate(ctx, id)),
  inventoryTransferEdit: mutation("cm.inventory.transfer_update", (ctx, { id, input }: Id & { input: Edit }) => edit(ctx, id, input)),
  inventoryTransferCancel: mutation("cm.inventory.transfer_cancel", (ctx, { id }: Id) => close(ctx, id, false)),
  inventoryTransferDelete: mutation("cm.inventory.transfer_delete", (ctx, { id }: Id) => close(ctx, id, true)),
  inventoryTransferSetItems: mutation("cm.inventory.transfer_update", (ctx, { input }: { input: Id & { lineItems: Item[] } }) => changeItems(ctx, input)),
  inventoryTransferRemoveItems: mutation("cm.inventory.transfer_update", (ctx, { input }: { input: Id & { transferLineItemIds?: string[] | null } }) => changeItems(ctx, input)),
  inventoryShipmentCreate: mutation("cm.inventory_shipment.create", (ctx, { input }: { input: ShipmentInput }) => draftShipment(ctx, input)),
  inventoryShipmentCreateInTransit: mutation("cm.inventory_shipment.create_in_transit", (ctx, { input }: { input: ShipmentInput }) => draftShipment(ctx, input)),
  inventoryShipmentDelete: mutation("cm.inventory_shipment.delete", (ctx, { id }: Id) => editableShipment(ctx, id, true)),
  inventoryShipmentAddItems: mutation("cm.inventory_shipment.update", (ctx, args: Id & { lineItems: Item[] }) => repack(ctx, args)),
  inventoryShipmentRemoveItems: mutation("cm.inventory_shipment.update", (ctx, { id, lineItems }: Id & { lineItems: string[] }) => repack(ctx, { id, lineItemIds: lineItems })),
  inventoryShipmentUpdateItemQuantities: mutation("cm.inventory_shipment.update", (ctx, { id, items }: Id & { items?: QuantityChange[] | null }) => repack(ctx, { id, items: items ?? [] })),
  inventoryShipmentSetBarcode: mutation("cm.inventory_shipment.update", (ctx, { id, barcode }: Id & { barcode: string }) => editShipment(ctx, id, { barcode })),
  inventoryShipmentSetTracking: mutation("cm.inventory_shipment.update", (ctx, { id, tracking }: Id & { tracking: Tracking }) => editShipment(ctx, id, {
    trackingNumber: tracking.trackingNumber, trackingCompany: tracking.company, trackingUrl: tracking.trackingUrl, estimatedArrivalAt: tracking.arrivesAt,
  })),
  inventoryShipmentMarkInTransit: mutation("cm.inventory_shipment.ship", (ctx, args: Id & { dateShipped?: string | null }) => ship(ctx, args)),
  inventoryShipmentReceive: mutation("cm.inventory_shipment.receive", (ctx, args: Receipt) => receive(ctx, args)),
};

export async function resolveTransferNode(ctx: AdminGraphqlCtx, rawId: string) {
  const parsed = parseAdminGid(rawId);
  if (!parsed || !isUuid(parsed.id)) return null;
  switch (parsed.type) {
    case "InventoryTransfer": return transfer(ctx, rawId);
    case "InventoryShipment": return shipment(ctx, rawId);
    case "InventoryTransferLineItem": {
      const l = inventoryTransferLines;
      const [line] = await ctx.db.select().from(l).where(and(eq(l.orgId, ctx.orgId), eq(l.id, parsed.id)));
      return line ? (await transferItems(ctx, line.transferId)).find(item => item.id === adminGid(parsed.type, line.id)) ?? null : null;
    }
    case "InventoryShipmentLineItem": {
      const l = inventoryShipmentLines;
      const [line] = await ctx.db.select().from(l).where(and(eq(l.orgId, ctx.orgId), eq(l.id, parsed.id)));
      return line ? (await shipmentItems(ctx, line.shipmentId)).find(item => item.id === adminGid(parsed.type, line.id)) ?? null : null;
    }
    default: return null;
  }
}

function unsupported(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function uuid(raw: string, type: string) {
  const id = parseTypedGid(raw, type);
  return id?.kind === "uuid" ? id.id : null;
}

async function transferRow(ctx: AdminGraphqlCtx, raw: string) {
  const id = uuid(raw, "InventoryTransfer");
  if (!id) return null;
  const t = inventoryTransfers;
  const [row] = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.id, id)));
  return row ?? null;
}

async function shipmentRow(ctx: AdminGraphqlCtx, raw: string) {
  const id = uuid(raw, "InventoryShipment");
  if (!id) return null;
  const s = inventoryShipments;
  const [row] = await ctx.db.select().from(s).where(and(eq(s.orgId, ctx.orgId), eq(s.id, id)));
  return row ?? null;
}

async function transfer(ctx: AdminGraphqlCtx, raw: string) {
  const row = await transferRow(ctx, raw);
  return row ? transferNode(ctx, row) : null;
}

async function shipment(ctx: AdminGraphqlCtx, raw: string) {
  const row = await shipmentRow(ctx, raw);
  return row ? shipmentNode(ctx, row) : null;
}

export async function locationFilter(ctx: AdminGraphqlCtx, query?: string | null) {
  const ids = /(?:origin|destination)_id/i.test(query ?? "")
    ? await once(ctx, "inventory-location-ids", () => ctx.db.select({ id: locations.id }).from(locations).where(eq(locations.orgId, ctx.orgId)))
    : [];
  return (column: SQLWrapper, value: string, op: CompareOp) => {
    const raw = searchId(value, "Location");
    const parsed = parseTypedGid(adminGid("Location", raw), "Location");
    if (!parsed) return sql`false`;
    if (parsed.kind === "uuid") return sql`${column} ${sql.raw(op)} ${parsed.id}`;
    const legacy = narrowDerivedId(parsed.legacyId);
    return inArray(column, ids.filter(row => matchId(derivedLegacyId(row.id), row.id, legacy, "Location", op)).map(row => row.id));
  };
}

async function transferPage(ctx: AdminGraphqlCtx, args: SearchPageArgs & { savedSearchId?: string | null }) {
  if (args.savedSearchId != null) unsupported("Saved searches are unavailable for transfers.");
  const t = inventoryTransfers;
  const s = inventoryShipments;
  const l = inventoryTransferLines;
  const scope = eq(t.orgId, ctx.orgId);
  const status = sql`case when ${t.status} = 'draft' and ${t.readyAt} is not null then 'READY_TO_SHIP' when ${t.status} = 'in_transit' then 'IN_PROGRESS' else upper(${t.status}) end`;
  const created = sql`coalesce(uuid_extract_timestamp(${t.id}), ${t.dateCreated})`;
  const name = sql`concat('#T', ${t.number})`;
  const site = (id: SQLWrapper) => sql`(select lower(${locations.name}) from ${locations}
    where ${locations.orgId} = ${t.orgId} and ${locations.id} = ${id})`;
  const sortBy: Record<string, SQLWrapper> = {
    CREATED_AT: created, STATUS: status, NAME: name, ORIGIN_NAME: site(t.originLocationId), DESTINATION_NAME: site(t.destinationLocationId),
    EXPECTED_SHIPMENT_ARRIVAL: sql`(select coalesce(min(${s.estimatedArrivalAt}), 'infinity') from ${s}
      where ${s.orgId} = ${t.orgId} and ${s.transferId} = ${t.id} and ${s.status} in ('DRAFT','IN_TRANSIT','PARTIALLY_RECEIVED'))`,
  };
  if (args.sortKey === "SOURCE_NAME") unsupported("Transfer sources are unavailable.");
  const key = sortBy[args.sortKey ?? ""];
  const sort: PageSort = { columns: key ? [key, t.id] : [t.id] };
  const atLocation = await locationFilter(ctx, args.query);
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(sql`null::bigint`, t.id, value, "InventoryTransfer", op);
      case "origin_id": case "destination_id": return atLocation(
        field === "origin_id" ? t.originLocationId : t.destinationLocationId, value, op);
      case "created_at": return dateMatches(created, op, value);
      case "status": return textMatches(status, value, prefix, true);
      case "tag": return tagMatches(t.tags, value, prefix);
      case "tag_not": return sql`not ${tagMatches(t.tags, value, prefix)}`;
      case "product_id": case "product_variant_id": return sql`exists (select 1 from ${l}
        inner join ${variants} on ${variants.orgId} = ${l.orgId} and ${variants.id} = ${l.variantId}
        inner join ${products} on ${products.orgId} = ${variants.orgId} and ${products.id} = ${variants.productId}
        where ${l.orgId} = ${t.orgId} and ${l.transferId} = ${t.id} and ${field === "product_id"
          ? idMatches(products.legacyId, products.id, value, "Product", op)
          : idMatches(variants.legacyId, variants.id, value, "ProductVariant", op)})`;
      default: unsupported(`Unsupported inventory transfer filter: ${field}.`);
    }
  }, (value, prefix) => or(textMatches(name, value, prefix), textMatches(t.referenceName, value, prefix),
    textMatches(t.note, value, prefix), tagMatches(t.tags, value, prefix)));
  return paginateInSql(ctx.db, t, "InventoryTransfer", scope, and(scope, search), sort, args, row => transferNode(ctx, row));
}

async function shipmentPage(ctx: AdminGraphqlCtx, args: SearchPageArgs, transferId?: string) {
  const s = inventoryShipments;
  const t = inventoryTransfers;
  const scope = and(eq(s.orgId, ctx.orgId), transferId ? eq(s.transferId, transferId) : undefined)!;
  const status = sql`case when ${s.status} = 'CANCELED' then 'OTHER' else ${s.status} end`;
  const key = args.sortKey === "STATUS" ? status : args.sortKey === "CREATED_AT" ? s.createdAt : null;
  const sort: PageSort = { columns: key ? [key, s.id] : [s.id] };
  const atLocation = await locationFilter(ctx, args.query);
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(sql`null::bigint`, s.id, value, "InventoryShipment", op);
      case "created_at": return dateMatches(s.createdAt, op, value);
      case "status": return textMatches(status, value, prefix, true);
      case "barcode": return textMatches(s.barcode, value, prefix, true);
      case "tracking_number": return textMatches(s.trackingNumber, value, prefix, true);
      case "destination_id": return sql`exists (select 1 from ${t} where ${t.orgId} = ${s.orgId} and ${t.id} = ${s.transferId}
        and ${atLocation(t.destinationLocationId, value, op)})`;
      default: unsupported(`Unsupported inventory shipment filter: ${field}.`);
    }
  }, (value, prefix) => or(textMatches(s.trackingNumber, value, prefix), textMatches(s.trackingCompany, value, prefix)));
  return paginateInSql(ctx.db, s, "InventoryShipment", scope, and(scope, search), sort, args, row => shipmentNode(ctx, row));
}

// Native transfer and line IDs are UUIDv7. Their creation times are independent of the merchant's dateCreated.
function createdAt(id: string, fallback: Date) {
  return (id[14] === "7" ? new Date(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16)) : fallback).toISOString();
}

function lineSelection<L extends { id: string; variant: Variant | undefined }>(lines: L[], type: string, query?: string | null) {
  const expr = parseSearchQuery(query);
  return lines.filter(line => evalSearch(expr, line, (item, field, op, value, prefix) => {
    switch (field) {
      case "id": return matchId(null, parseAdminGid(item.id)!.id, value, type, op);
      case "sku": return matchText(item.variant?.sku, value, prefix, true);
      case "barcode": return matchText(item.variant?.barcode, value, prefix, true);
      case "inventory_item_id": return !!item.variant && matchId(item.variant.legacyId, item.variant.id, value, "InventoryItem", op);
      default: unsupported(`Unsupported ${type} filter: ${field}.`);
    }
  }, (item, value, prefix) => matchText(item.variant?.title, value, prefix) || matchText(item.variant?.sku, value, prefix)));
}

function itemFields<L extends { id: string; variant: Variant | undefined }>(type: string, items: () => Promise<L[]>) {
  return {
    lineItems: async (args: SearchPageArgs) => paginate(type, lineSelection(await items(), type, args.query), row => row.id, args),
    lineItemsCount: async (args: CountArgs) => countResult(lineSelection(await items(), type, args.query).length, args),
  };
}

// Line identity, counts and status belong to the governed receipt. Only the related inventory
// item is a live lookup. A removed variant leaves a nullable inventoryItem on its historical line.
async function receiptItems<L extends { id: string; inventoryItemId: string }, T>(
  ctx: AdminGraphqlCtx, lines: L[], map: (line: L, variant: Variant | undefined) => T,
) {
  const rows = await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId),
    inArray(variants.id, lines.map(line => line.inventoryItemId))));
  const byId = new Map(rows.map(row => [row.id, row]));
  return lines.toSorted((a, b) => a.id.localeCompare(b.id)).map(line => map(line, byId.get(line.inventoryItemId)));
}

function transferLine<V extends Variant | undefined>(
  ctx: AdminGraphqlCtx, line: TransferReceipt["lineItems"][number], variant: V, picked: number, canceled: boolean, date: Date,
) {
  const shippable = canceled ? 0 : line.totalQuantity - line.shippedQuantity;
  return {
    __typename: "InventoryTransferLineItem", id: adminGid("InventoryTransferLineItem", line.id), createdAt: createdAt(line.id, date),
    variant, inventoryItem: () => variant ? inventoryItemNode(ctx, variant) : null, totalQuantity: line.totalQuantity,
    shippedQuantity: line.shippedQuantity, received: line.receivedQuantity + line.rejectedQuantity,
    pickedForShipmentQuantity: picked, shippableQuantity: shippable, processableQuantity: shippable - picked,
  };
}

function transferItems(ctx: AdminGraphqlCtx, id: string) {
  return once(ctx, `transfer-items:${id}`, async () => {
    const l = inventoryTransferLines;
    const sl = inventoryShipmentLines;
    const s = inventoryShipments;
    const t = inventoryTransfers;
    const picked = sql<number>`(select coalesce(sum(${sl.quantity}), 0)::int from ${sl}
      inner join ${s} on ${s.orgId} = ${sl.orgId} and ${s.id} = ${sl.shipmentId}
      where ${s.orgId} = ${l.orgId} and ${s.transferId} = ${l.transferId} and ${sl.variantId} = ${l.variantId}
      and ${s.status} = 'DRAFT')`;
    const rows = await ctx.db.select({ line: l, variant: variants, picked, status: t.status, date: t.dateCreated }).from(l)
      .innerJoin(variants, and(eq(variants.orgId, l.orgId), eq(variants.id, l.variantId)))
      .innerJoin(t, and(eq(t.orgId, l.orgId), eq(t.id, l.transferId)))
      .where(and(eq(l.orgId, ctx.orgId), eq(l.transferId, id))).orderBy(asc(l.id));
    return rows.map(({ line, variant, picked, status, date }) => transferLine(ctx,
      { ...line, totalQuantity: line.quantity, inventoryItemId: line.variantId }, variant, picked, status === "canceled", date));
  });
}

function transferNode(ctx: AdminGraphqlCtx, source: Transfer | TransferReceipt, picked: Record<string, number> = {}) {
  const row = "lineItems" in source ? source : transferView(source, []);
  const date = new Date(row.dateCreated);
  const items = () => "lineItems" in source
    ? once(ctx, `transfer-receipt:${row.id}`, () => receiptItems(ctx, row.lineItems, (line, variant) =>
      transferLine(ctx, line, variant, picked[line.inventoryItemId] ?? 0, row.status === "CANCELED", date)))
    : transferItems(ctx, row.id);
  const site = (id: string) => ({ location: async () => {
    const location = await findLocationByGid(ctx, adminGid("Location", id));
    return location ? locationNode(ctx, location) : null;
  } });
  return {
    __typename: "InventoryTransfer", id: adminGid("InventoryTransfer", row.id), name: row.name,
    status: row.status === "IN_TRANSIT" ? "IN_PROGRESS" : row.status,
    createdAt: createdAt(row.id, date), dateCreated: row.dateCreated,
    referenceName: row.referenceName, note: row.note, tags: row.tags,
    origin: site(row.originLocationId), destination: site(row.destinationLocationId),
    totalQuantity: async () => (await items()).reduce((sum, line) => sum + line.totalQuantity, 0),
    receivedQuantity: async () => (await items()).reduce((sum, line) => sum + line.received, 0),
    ...itemFields("InventoryTransferLineItem", items),
    shipments: (args: PageArgs) => shipmentPage(ctx, args, row.id),
  };
}

function shipmentLine<V extends Variant | undefined>(
  ctx: AdminGraphqlCtx, line: ShipmentReceipt["lines"][number], variant: V, canceled: boolean, date: Date,
) {
  const acceptedQuantity = line.acceptedQuantity + line.damagedQuantity + line.qualityControlQuantity;
  const remaining = line.quantity - acceptedQuantity - line.rejectedQuantity;
  return {
    __typename: "InventoryShipmentLineItem", id: adminGid("InventoryShipmentLineItem", line.id), createdAt: createdAt(line.id, date),
    variant, inventoryItem: () => variant ? inventoryItemNode(ctx, variant) : null, quantity: line.quantity,
    acceptedQuantity, rejectedQuantity: line.rejectedQuantity, canceledQuantity: canceled ? remaining : 0,
    unreceivedQuantity: canceled ? 0 : remaining,
  };
}

function shipmentItems(ctx: AdminGraphqlCtx, id: string) {
  return once(ctx, `shipment-items:${id}`, async () => {
    const l = inventoryShipmentLines;
    const s = inventoryShipments;
    const rows = await ctx.db.select({ line: l, variant: variants, status: s.status, date: s.createdAt }).from(l)
      .innerJoin(variants, and(eq(variants.orgId, l.orgId), eq(variants.id, l.variantId)))
      .innerJoin(s, and(eq(s.orgId, l.orgId), eq(s.id, l.shipmentId)))
      .where(and(eq(l.orgId, ctx.orgId), eq(l.shipmentId, id))).orderBy(asc(l.id));
    return rows.map(({ line, variant, status, date }) => shipmentLine(ctx,
      { ...line, inventoryItemId: line.variantId }, variant, status === "CANCELED", date));
  });
}

function shipmentNode(ctx: AdminGraphqlCtx, source: Shipment | ShipmentReceipt) {
  const row = "lines" in source ? source : shipmentView(source, []);
  const items = () => "lines" in source
    ? once(ctx, `shipment-receipt:${row.id}`, () => receiptItems(ctx, row.lines, (line, variant) =>
      shipmentLine(ctx, line, variant, row.status === "CANCELED", new Date(row.createdAt))))
    : shipmentItems(ctx, row.id);
  const total = (key: "quantity" | "acceptedQuantity" | "rejectedQuantity" | "canceledQuantity") =>
    async () => (await items()).reduce((sum, line) => sum + line[key], 0);
  return {
    __typename: "InventoryShipment", id: adminGid("InventoryShipment", row.id), name: `#S${row.id}`,
    barcode: row.barcode, status: row.status === "CANCELED" ? "OTHER" : row.status, createdAt: row.createdAt, dateCreated: row.createdAt,
    dateShipped: row.shippedAt,
    // The row stores completion time. Shopify asks for the initial receipt, including a partial receipt.
    dateReceived: async () => {
      if (!row.shippedAt || row.status === "IN_TRANSIT") return null;
      const [first] = await ctx.db.select({ at: outbox.createdAt }).from(outbox).where(and(eq(outbox.orgId, ctx.orgId),
        eq(outbox.topic, "inventory_shipments/receive"), sql`${outbox.payload}->>'id' = ${row.id}`)).orderBy(asc(outbox.createdAt)).limit(1);
      return first?.at.toISOString() ?? null;
    },
    tracking: row.trackingNumber || row.trackingCompany || row.trackingUrl || row.estimatedArrivalAt ? {
      trackingNumber: row.trackingNumber, company: row.trackingCompany, trackingUrl: row.trackingUrl,
      arrivesAt: row.estimatedArrivalAt,
    } : null,
    lineItemTotalQuantity: total("quantity"), totalAcceptedQuantity: total("acceptedQuantity"),
    totalRejectedQuantity: total("rejectedQuantity"), totalCanceledQuantity: total("canceledQuantity"),
    totalReceivedQuantity: async () => (await items()).reduce((sum, line) => sum + line.quantity - line.unreceivedQuantity, 0),
    ...itemFields("InventoryShipmentLineItem", items),
  };
}

function shipmentErrors(operation: string, errors: GenericUserError[], params?: Params) {
  return errors.map(error => {
    const field = error.field;
    if (!field || field[0] !== "input") return error;
    const adding = operation === "inventoryShipmentAddItems";
    if (adding && field[1] === "lineItems") return { ...error, field: field.slice(1) };
    if (field[1] !== "lines" || !params) return error;
    const { lines } = params.body as { lines: Item[] };
    const original = Number(field[2]);
    const quantity = field[3] === "quantity";
    const code = quantity ? "INVALID_QUANTITY" : "ITEM_NOT_FOUND";
    if (operation === "inventoryShipmentUpdateItemQuantities" || adding) {
      const index = (params.changedItems as string[]).indexOf(lines[original]?.inventoryItemId);
      const key = adding ? "lineItems" : "items";
      const property = quantity ? "quantity" : adding ? "inventoryItemId" : "shipmentLineItemId";
      return { ...error, code, field: index < 0 ? [key] : [key, String(index), property] };
    }
    return error;
  });
}

function mutation<A extends Params>(action: ActionName, plan: (ctx: AdminGraphqlCtx, args: A) => Promise<Params>) {
  return async (_: unknown, args: A, ctx: AdminGraphqlCtx, info: GraphQLResolveInfo) => {
    const operation = info.fieldName;
    const codes = info.schema.getType(operation[0].toUpperCase() + operation.slice(1) + "UserErrorCode");
    if (!isEnumType(codes)) throw new Error(`Missing error enum for ${operation}`);
    const allowedCodes = new Set(codes.getValues().map(v => v.name));
    const field = ["input" in args ? "input" : "id"];
    try {
      // The same native action handles several mutations. Keep both the original GraphQL intent and the
      // exact planned write, including the version and pre-write delta, so a retry needs no live preconditions.
      const graphqlDigest = paramsDigest({ operation, args });
      const prior = await findPriorGovRequest(ctx, action);
      if (prior && prior.graphqlDigest !== graphqlDigest) {
        throw userError(409, field, "The idempotency key was used with different parameters", "IDEMPOTENCY_KEY_PARAMETER_MISMATCH");
      }
      const params = prior ?? { ...await plan(ctx, args), graphqlDigest };
      const result = await runGoverned(ctx, action, params, { field, allowedCodes });
      if (!result.ok) return { userErrors: shipmentErrors(operation, result.userErrors, params) };
      ctx.memo.clear();
      const body = shownBody(result.result) as { deletedInventoryShipmentId?: string; deletedInventoryTransferId?: string; inventoryTransfer?: TransferReceipt; inventoryShipment?: ShipmentReceipt; picked?: Record<string, number> };
      if (body.deletedInventoryTransferId) return { deletedId: adminGid("InventoryTransfer", body.deletedInventoryTransferId), userErrors: [] };
      if (body.deletedInventoryShipmentId) return { id: adminGid("InventoryShipment", body.deletedInventoryShipmentId), userErrors: [] };
      if (body.inventoryShipment) {
        const receipt = body.inventoryShipment;
        const inventoryShipment = shipmentNode(ctx, receipt);
        const changed = () => {
          const ids = new Set(params.changedItems as string[]);
          return receiptItems(ctx, receipt.lines.filter(line => ids.has(line.inventoryItemId)), (line, variant) =>
            shipmentLine(ctx, line, variant, false, new Date(receipt.createdAt)));
        };
        return { inventoryShipment, shipment: inventoryShipment, addedItems: changed, updatedLineItems: changed, userErrors: [] };
      }
      if (!body.inventoryTransfer) throw new Error(`No transfer in ${operation} result`);
      const inventoryTransfer = transferNode(ctx, body.inventoryTransfer, body.picked);
      return { inventoryTransfer, updatedLineItems: params.updatedLineItems, removedQuantities: params.removedQuantities, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, allowedCodes);
      if (!userErrors) throw error;
      return { userErrors: shipmentErrors(operation, userErrors) };
    }
  };
}

async function target(ctx: AdminGraphqlCtx, raw: string, field = ["id"]) {
  const row = await transferRow(ctx, raw);
  if (!row) throw userError(404, field, "Transfer not found", "TRANSFER_NOT_FOUND");
  return row;
}

async function siteId(ctx: AdminGraphqlCtx, raw: string | null | undefined, key: string) {
  if (!raw) throw userError(400, ["input", key], "This shop requires both locations", "LOCATION_REQUIRED");
  const row = await findLocationByGid(ctx, raw);
  if (!row) throw userError(404, ["input", key], "Location not found", "LOCATION_NOT_FOUND");
  if (!row.active) throw userError(409, ["input", key], "The location is inactive", "LOCATION_NOT_ACTIVE");
  return row.id;
}

function metadata(input: Metadata) {
  if (input.tags) {
    checkInputSize("tags", input.tags.length);
    for (const [i, tag] of input.tags.entries()) {
      if (!tag.trim()) throw userError(400, ["input", "tags", i], "Tags must not be blank", "INVALID_TAG");
      if (tag.length > 255) throw userError(400, ["input", "tags", i], "A tag may have at most 255 characters", "TAG_EXCEEDS_MAX_LENGTH");
    }
  }
  return { note: input.note, referenceName: input.referenceName, tags: input.tags === null ? [] : input.tags };
}

function checkLineTotal(items: Item[]) {
  if (items.reduce((sum, line) => sum + line.quantity, 0) > 2_147_483_647) {
    throw userError(400, ["input", "lineItems"], "The total quantity exceeds the GraphQL Int range", "INVALID_QUANTITY");
  }
}

async function resolveItems(ctx: AdminGraphqlCtx, lineItems: Item[]) {
  checkInputSize("lineItems", lineItems.length);
  if (!lineItems.length) throw userError(400, ["input", "lineItems"], "Include at least one line item", "EMPTY_SHIPMENT_INPUT");
  checkLineTotal(lineItems);
  const ids = lineItems.map(item => parseTypedGid(item.inventoryItemId, "InventoryItem"));
  const rows = await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), or(
    inArray(variants.id, ids.flatMap(id => id?.kind === "uuid" ? [id.id] : [])),
    inArray(variants.legacyId, ids.flatMap(id => id?.kind === "legacy" ? [id.legacyId] : [])),
  )));
  const bundles = await ctx.db.select({ id: bundleComponents.bundleVariantId }).from(bundleComponents)
    .where(and(eq(bundleComponents.orgId, ctx.orgId), inArray(bundleComponents.bundleVariantId, rows.map(row => row.id))));
  const byId = new Map(rows.map(row => [row.id, row]));
  const byLegacy = new Map(rows.map(row => [row.legacyId, row]));
  const seen = new Set<string>();
  return lineItems.map(({ quantity }, index) => {
    const id = ids[index];
    const row = id?.kind === "legacy" ? byLegacy.get(id.legacyId) : id && byId.get(id.id);
    const item = ["input", "lineItems", index, "inventoryItemId"];
    if (!row) throw userError(404, item, "Inventory item not found", "ITEM_NOT_FOUND");
    if (seen.has(row.id)) throw userError(400, item, "Each inventory item may appear once", "DUPLICATE_ITEM");
    if (!row.inventoryTracked) throw userError(400, item, "The item does not track inventory", "UNTRACKED_ITEM");
    if (bundles.some(bundle => bundle.id === row.id)) throw userError(400, item, "Bundles have no stock of their own", "BUNDLED_ITEM");
    if (quantity <= 0) throw userError(400, ["input", "lineItems", index, "quantity"], "The quantity must be positive", "INVALID_QUANTITY");
    seen.add(row.id);
    return { variant: row, quantity };
  });
}

async function create(ctx: AdminGraphqlCtx, input: Create) {
  const originLocationId = await siteId(ctx, input.originLocationId, "originLocationId");
  const destinationLocationId = await siteId(ctx, input.destinationLocationId, "destinationLocationId");
  if (originLocationId === destinationLocationId) {
    throw userError(400, ["input", "destinationLocationId"], "Use two different locations", "TRANSFER_ORIGIN_CANNOT_BE_THE_SAME_AS_DESTINATION");
  }
  const lineItems = (await resolveItems(ctx, input.lineItems)).map(({ variant, quantity }) => ({ inventoryItemId: variant.id, quantity }));
  return { body: transferCreateInput({ ...metadata(input), originLocationId, destinationLocationId, lineItems, dateCreated: input.dateCreated ?? undefined }) };
}

async function duplicate(ctx: AdminGraphqlCtx, id: string) {
  const row = await target(ctx, id);
  const lineItems = (await transferItems(ctx, row.id)).map(line => ({ inventoryItemId: line.variant.id, quantity: line.totalQuantity }));
  checkLineTotal(lineItems);
  return { body: transferCreateInput({ ...metadata(row), originLocationId: row.originLocationId, destinationLocationId: row.destinationLocationId, lineItems }) };
}

async function edit(ctx: AdminGraphqlCtx, id: string, input: Edit) {
  const row = await target(ctx, id);
  if (row.status !== "draft" || row.readyAt) throw userError(409, ["id"], "Only draft transfers can be edited", "TRANSFER_LOCATION_IMMUTABLE");
  if (Object.keys(input).length === 0) throw userError(400, ["input"], "Specify a change to the transfer", "INVALID");
  const originLocationId = input.originId === undefined ? row.originLocationId : await siteId(ctx, input.originId, "originId");
  const destinationLocationId = input.destinationId === undefined ? row.destinationLocationId : await siteId(ctx, input.destinationId, "destinationId");
  if (originLocationId === destinationLocationId) {
    throw userError(400, ["input", "destinationId"], "Use two different locations", "TRANSFER_ORIGIN_CANNOT_BE_THE_SAME_AS_DESTINATION");
  }
  return { id: row.id, expectedVersion: row.version, body: transferUpdateInput({ ...metadata(input), originLocationId, destinationLocationId }) };
}

async function close(ctx: AdminGraphqlCtx, id: string, deleting: boolean) {
  const row = await target(ctx, id);
  if (deleting ? (row.status !== "draft" || row.readyAt) && row.status !== "canceled" : row.status === "canceled" || row.status === "transferred") {
    throw userError(409, ["id"], `Cannot ${deleting ? "delete" : "cancel"} a ${row.status} transfer`, "INVALID_TRANSFER_STATUS");
  }
  const s = inventoryShipments;
  const [shipment] = await ctx.db.select({ id: s.id }).from(s).where(and(eq(s.orgId, ctx.orgId), eq(s.transferId, row.id))).limit(1);
  if (shipment) throw userError(409, ["id"], "The transfer has shipments", deleting ? "INVALID_STATE" : "SHIPMENT_EXISTS");
  return { id: row.id, expectedVersion: row.version, requireNoShipments: true };
}

async function changeItems(ctx: AdminGraphqlCtx, input: Id & ({ lineItems: Item[] } | { transferLineItemIds?: string[] | null })) {
  const row = await target(ctx, input.id, ["input", "id"]);
  if (row.status !== "draft" || row.readyAt) throw userError(409, ["input", "id"], "Only a draft transfer can be changed", "INVALID_TRANSFER_STATUS");
  const current = await transferItems(ctx, row.id);
  if (current.some(line => line.pickedForShipmentQuantity)) {
    throw userError(409, ["input", "id"], "This transfer already has draft shipments", "INVALID_TRANSFER_STATUS");
  }
  const next = new Map(current.map(line => [line.variant.id, line.totalQuantity]));
  const changes: { inventoryItemId: string; deltaQuantity: number; newQuantity: number }[] = [];
  if ("lineItems" in input) {
    for (const { variant, quantity } of await resolveItems(ctx, input.lineItems)) {
      changes.push({ inventoryItemId: adminGid("InventoryItem", variant.legacyId), deltaQuantity: quantity - (next.get(variant.id) ?? 0), newQuantity: quantity });
      next.set(variant.id, quantity);
    }
  } else {
    const ids = input.transferLineItemIds ?? [];
    checkInputSize("transferLineItemIds", ids.length);
    if (!ids.length) throw userError(400, ["input", "transferLineItemIds"], "Specify the lines to remove", "ITEM_NOT_FOUND");
    const byId = new Map(current.map(line => [parseAdminGid(line.id)!.id, line]));
    for (const [i, raw] of ids.entries()) {
      const line = byId.get(uuid(raw, "InventoryTransferLineItem") ?? "");
      if (!line || !next.delete(line.variant.id)) {
        throw userError(404, ["input", "transferLineItemIds", i], "Unknown or repeated transfer line", "ITEM_NOT_FOUND");
      }
      changes.push({ inventoryItemId: adminGid("InventoryItem", line.variant.legacyId), deltaQuantity: -line.totalQuantity, newQuantity: 0 });
    }
  }
  if (!next.size) throw userError(400, ["input", "transferLineItemIds"], "The transfer must retain at least one item", "INVALID");
  const lineItems = Array.from(next, ([inventoryItemId, quantity]) => ({ inventoryItemId, quantity }));
  checkLineTotal(lineItems);
  return {
    id: row.id, expectedVersion: row.version, body: transferUpdateInput({ lineItems }),
    ...("lineItems" in input ? { updatedLineItems: changes } : { removedQuantities: changes }),
  };
}

async function draftShipment(ctx: AdminGraphqlCtx, input: ShipmentInput) {
  const row = await target(ctx, input.movementId, ["input", "movementId"]);
  if (row.status === "transferred" || row.status === "canceled") {
    throw userError(409, ["input", "movementId"], "The transfer is closed", "INVALID_TRANSFER_STATUS");
  }
  const tracking = input.trackingInput;
  const url = tracking?.trackingUrl;
  if (url != null && (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol))) {
    throw userError(400, ["input", "trackingInput", "trackingUrl"], "Use an HTTP or HTTPS tracking URL", "INVALID_URL");
  }
  const items = await resolveItems(ctx, input.lineItems);
  const available = new Map((await transferItems(ctx, row.id)).map(line => [line.variant.id, line.processableQuantity]));
  const lines = items.map(({ variant, quantity }, index) => {
    const room = available.get(variant.id);
    if (room == null) throw userError(404, ["input", "lineItems", index, "inventoryItemId"], "Item not on this transfer", "ITEM_NOT_FOUND");
    if (quantity > room) throw userError(409, ["input", "lineItems", index, "quantity"], `Only ${room} units remain`, "INVALID_QUANTITY");
    return { inventoryItemId: variant.id, quantity };
  });
  return {
    id: row.id, expectedVersion: row.version,
    body: shipmentCreateInput({
      lines, barcode: input.barcode ?? undefined, trackingNumber: tracking?.trackingNumber ?? undefined, trackingCompany: tracking?.company ?? undefined,
      trackingUrl: url ?? undefined, estimatedArrivalAt: tracking?.arrivesAt ?? undefined,
    }),
  };
}

async function editableShipment(ctx: AdminGraphqlCtx, raw: string, draftOnly: boolean) {
  const row = await shipmentRow(ctx, raw);
  if (!row) throw userError(404, ["id"], "Shipment not found", "SHIPMENT_NOT_FOUND");
  if (draftOnly && row.status !== "DRAFT") throw userError(409, ["id"], "This requires a draft shipment", "INVALID_SHIPMENT_STATUS");
  return { id: row.id, expectedVersion: row.version };
}

async function editShipment(ctx: AdminGraphqlCtx, raw: string, body: Params) {
  shipmentUpdateInput(body);
  return { ...await editableShipment(ctx, raw, false), body };
}

type QuantityChange = { shipmentLineItemId: string; quantity: number };
type Repack = Id & ({ lineItems: Item[] } | { lineItemIds: string[] } | { items: QuantityChange[] });

async function repack(ctx: AdminGraphqlCtx, args: Repack) {
  const target = await editableShipment(ctx, args.id, true);
  const current = await shipmentItems(ctx, target.id);
  const lines = new Map(current.map(line => [line.variant.id, line.quantity]));
  const changedItems: string[] = [];
  if ("lineItems" in args) {
    const items = await resolveItems(ctx, args.lineItems);
    for (const [i, { variant, quantity }] of items.entries()) {
      if (lines.has(variant.id)) throw userError(400, ["lineItems", i, "inventoryItemId"], "Item already on this shipment", "DUPLICATE_ITEM");
      lines.set(variant.id, quantity);
      changedItems.push(variant.id);
    }
  } else {
    const removing = "lineItemIds" in args;
    const field = removing ? "lineItems" : "items";
    const changes = removing ? args.lineItemIds.map(shipmentLineItemId => ({ shipmentLineItemId, quantity: 0 })) : args.items;
    checkInputSize(field, changes.length);
    if (!changes.length) throw userError(400, [field], "Specify at least one shipment line", "INVALID_QUANTITY");
    const byId = new Map(current.map(line => [parseAdminGid(line.id)!.id, line.variant.id]));
    for (const [i, { shipmentLineItemId, quantity }] of changes.entries()) {
      const id = uuid(shipmentLineItemId, "InventoryShipmentLineItem");
      const variant = id && byId.get(id);
      if (!variant) throw userError(404, [field, i], "Unknown or repeated shipment line", "ITEM_NOT_FOUND");
      byId.delete(id);
      if (removing) lines.delete(variant);
      else {
        if (quantity < 1) throw userError(400, [field, i, "quantity"], "Quantity must be positive", "INVALID_QUANTITY");
        lines.set(variant, quantity);
        changedItems.push(variant);
      }
    }
  }
  if (!lines.size) throw userError(400, ["lineItems"], "Delete the draft to remove its last item", "INVALID_QUANTITY");
  const body = { lines: Array.from(lines, ([inventoryItemId, quantity]) => ({ inventoryItemId, quantity })) };
  checkLineTotal(body.lines);
  shipmentUpdateInput(body);
  return { ...target, body, changedItems };
}

async function ship(ctx: AdminGraphqlCtx, args: Id & { dateShipped?: string | null }) {
  if (args.dateShipped != null) throw userError(400, ["dateShipped"], "Shipment times are recorded on dispatch", "INVALID");
  return editableShipment(ctx, args.id, true);
}

async function receive(ctx: AdminGraphqlCtx, args: Receipt) {
  if (args.dateReceived != null) throw userError(400, ["dateReceived"], "Receipt times are recorded on arrival", "INVALID_SHIPMENT_INPUT");
  if ((args.lineItems != null) === (args.bulkReceiveAction != null)) {
    throw userError(400, ["lineItems"], "Specify either line items or a bulk receive action", "INVALID_SHIPMENT_INPUT");
  }
  const row = await shipmentRow(ctx, args.id);
  if (!row) throw userError(404, ["id"], "Shipment not found", "SHIPMENT_NOT_FOUND");
  if (row.status !== "IN_TRANSIT" && row.status !== "PARTIALLY_RECEIVED") {
    throw userError(409, ["id"], "Only shipments in transit can be received", "INVALID_SHIPMENT_STATUS");
  }
  const items = await shipmentItems(ctx, row.id);
  const requested = args.lineItems ?? items.filter(line => line.unreceivedQuantity > 0).map(line => ({
    shipmentLineItemId: line.id, quantity: line.unreceivedQuantity, reason: args.bulkReceiveAction!,
  }));
  checkInputSize("lineItems", requested.length);
  if (!requested.length) throw userError(400, ["lineItems"], "Specify items to receive", "INVALID_SHIPMENT_INPUT");
  const remaining = new Map(items.map(line => [parseAdminGid(line.id)!.id, line.unreceivedQuantity]));
  // The native receipt records one row per line even when the caller splits its quantity by reason.
  const receipt = new Map<string, { shipmentLineId: string; accepted: number; rejected: number }>();
  for (const [i, item] of requested.entries()) {
    if (item.reason === "CANCELED") {
      throw userError(400, args.bulkReceiveAction ? ["bulkReceiveAction"] : ["lineItems", i, "reason"], "Canceling shipment units is unavailable", "INVALID_SHIPMENT_INPUT");
    }
    const id = uuid(item.shipmentLineItemId, "InventoryShipmentLineItem");
    if (!id || !remaining.has(id)) throw userError(404, ["lineItems", i, "shipmentLineItemId"], "Shipment line not found", "ITEM_NOT_FOUND");
    const left = remaining.get(id)!;
    if (item.quantity <= 0 || item.quantity > left) {
      throw userError(409, ["lineItems", i, "quantity"], `Only ${left} units remain to receive`, "INVALID_QUANTITY");
    }
    remaining.set(id, left - item.quantity);
    const line = receipt.get(id) ?? { shipmentLineId: id, accepted: 0, rejected: 0 };
    if (item.reason === "ACCEPTED") line.accepted += item.quantity;
    else line.rejected += item.quantity;
    receipt.set(id, line);
  }
  return { id: row.id, body: shipmentReceiveInput({ lines: [...receipt.values()] }) };
}
