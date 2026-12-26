import { and, asc, eq, inArray, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { products, purchaseOrderLines as lines, purchaseOrders as orders, variants } from "../db/schema.ts";
import { WriteError } from "../admin/input.ts";
import { money } from "../format.ts";
import { unitCostMinor } from "../inventory/purchase-orders-input.ts";
import { multiplyMinor } from "../money/money.ts";
import type { SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, isUuid, parseAdminGid, parseTypedGid } from "./gids.ts";
import { locationFilter } from "./inventory-transfers.ts";
import { paginate, paginateInSql } from "./paging.ts";
import { findLocationByGid, inventoryItemNode, locationNode } from "./queries.ts";
import { searchId, type CompareOp } from "./search.ts";
import { anyTextMatches, dateMatches, idMatches, numberMatches, searchInSql, textMatches } from "./sql-search.ts";

type Order = typeof orders.$inferSelect;
type LineArgs = SearchPageArgs & { lineItemId?: string | null };
const ORDER = "InventoryPurchaseOrder";
const LINE = "InventoryPurchaseOrderLineItem";

function unsupported(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

// Shopify's two statuses describe open orders. Receipts do not close a native order.
function openOrders(ctx: AdminGraphqlCtx) {
  return and(eq(orders.orgId, ctx.orgId), ne(orders.status, "closed"))!;
}

function uuidFilter(column: SQLWrapper, type: string, value: string, op: CompareOp) {
  const id = searchId(value, type);
  return isUuid(id) ? sql`${column} ${sql.raw(op)} ${id}` : sql`false`;
}

async function purchasePage(ctx: AdminGraphqlCtx, args: SearchPageArgs) {
  const atLocation = await locationFilter(ctx, args.query);
  const name = sql`concat('#PO', ${orders.number})`;
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    if (prefix) unsupported("Purchase order filters do not support prefixes.");
    switch (field) {
      case "id": return uuidFilter(orders.id, ORDER, value, op);
      case "destination_id": return atLocation(orders.destinationLocationId, value, op);
      case "status": {
        if (op !== "=") unsupported("Purchase order status requires equality.");
        switch (value.toUpperCase()) {
          case "DRAFT": return eq(orders.status, "draft");
          case "ORDERED": return inArray(orders.status, ["ordered", "partially_received", "received"]);
          default: return unsupported("Search open purchase orders by DRAFT or ORDERED.");
        }
      }
      default: return unsupported(`Unsupported purchase order filter: ${field}.`);
    }
  }, (value, prefix) => anyTextMatches([name, orders.supplierName, orders.referenceNumber], value, prefix));
  const scope = openOrders(ctx);
  return paginateInSql(ctx.db, orders, ORDER, scope, and(scope, search), { columns: [orders.id] }, args, row => orderNode(ctx, row));
}

function orderNode(ctx: AdminGraphqlCtx, row: Order) {
  return {
    __typename: ORDER,
    id: adminGid(ORDER, row.id),
    name: `#PO${row.number}`,
    status: row.status === "draft" ? "DRAFT" : "ORDERED",
    createdAt: row.createdAt.toISOString(),
    orderedAt: row.orderedAt?.toISOString() ?? null,
    currency: row.currency.trim(),
    origin: { supplierName: row.supplierName },
    destination: {
      location: async () => {
        const site = await findLocationByGid(ctx, adminGid("Location", row.destinationLocationId));
        return site && locationNode(ctx, site);
      },
    },
    lineItems: (args: LineArgs) => linePage(ctx, row, args),
  };
}

// Each native insertion, including a draft's replacement lines, issues new UUIDv7 line IDs.
const created = sql<Date>`uuid_extract_timestamp(${lines.id})`;

function lineSearch(order: Order, query?: string | null) {
  return searchInSql(query, (field, op, value, prefix) => {
    if (prefix && field !== "title") unsupported("Only title filters support a prefix on purchase order lines.");
    switch (field) {
      case "id": return uuidFilter(lines.id, LINE, value, op);
      case "variant_id": return idMatches(variants.legacyId, variants.id, value, "ProductVariant", op);
      case "title": {
        if (op !== "=") unsupported("Title filters require equality.");
        return textMatches(products.title, value, prefix);
      }
      case "created_at": return dateMatches(created, op, value === "now" ? new Date().toISOString() : value)
        ?? unsupported("Invalid line creation date.");
      case "incoming_quantity": {
        const incoming = order.status === "draft" ? sql`0` : sql`${lines.quantity} - ${lines.receivedQuantity} - ${lines.rejectedQuantity}`;
        return numberMatches(incoming, op, value);
      }
      case "unit_cost": {
        try {
          const amount = unitCostMinor(value, order.currency.trim(), ["query"]);
          return sql`${lines.unitCostMinor} ${sql.raw(op)} ${amount}`;
        } catch (error) {
          if (error instanceof WriteError) unsupported(error.message);
          throw error;
        }
      }
      default: return unsupported(`Unsupported purchase order line filter: ${field}.`);
    }
  }, (value, prefix) => anyTextMatches([products.title, variants.title, variants.sku], value, prefix));
}

// A native purchase order holds at most 250 lines. Fetch the catalog rows together for the line page.
function lineRows(ctx: AdminGraphqlCtx, filter: SQL | undefined) {
  return ctx.db.select({ order: orders, line: lines, variant: variants, title: products.title, created }).from(lines)
    .innerJoin(orders, and(eq(orders.orgId, lines.orgId), eq(orders.id, lines.purchaseOrderId)))
    .innerJoin(variants, and(eq(variants.orgId, lines.orgId), eq(variants.id, lines.variantId)))
    .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
    .where(and(openOrders(ctx), filter));
}

function lineNode(ctx: AdminGraphqlCtx, row: Awaited<ReturnType<typeof lineRows>>[number]) {
  const { line, order, variant } = row;
  const currency = order.currency.trim();
  return {
    __typename: LINE,
    id: adminGid(LINE, line.id),
    createdAt: new Date(row.created).toISOString(),
    title: row.title,
    variantTitle: variant.title,
    totalQuantity: line.quantity,
    unitCost: money(line.unitCostMinor, currency),
    subtotal: money(multiplyMinor(line.unitCostMinor, BigInt(line.quantity)), currency),
    inventoryItem: () => inventoryItemNode(ctx, variant),
    purchaseOrder: () => orderNode(ctx, order),
  };
}

async function linePage(ctx: AdminGraphqlCtx, order: Order, args: LineArgs) {
  const item = parseTypedGid(args.lineItemId, LINE);
  const byId = args.lineItemId == null ? undefined : item?.kind === "uuid" ? eq(lines.id, item.id) : sql`false`;
  const rows = await lineRows(ctx, and(eq(lines.purchaseOrderId, order.id), byId, lineSearch(order, args.query)))
    .orderBy(...(args.sortKey === "CREATED_AT" ? [asc(created), asc(lines.id)] : [asc(lines.id)]));
  return paginate(`${LINE}:${order.id}`, rows, row => row.line.id, args, row => lineNode(ctx, row));
}

export async function resolvePurchaseNode(ctx: AdminGraphqlCtx, rawId: string) {
  const parsed = parseAdminGid(rawId);
  if (!parsed || !isUuid(parsed.id)) return null;
  if (parsed.type === ORDER) {
    const [row] = await ctx.db.select().from(orders).where(and(openOrders(ctx), eq(orders.id, parsed.id)));
    return row ? orderNode(ctx, row) : null;
  }
  if (parsed.type === LINE) {
    const [row] = await lineRows(ctx, eq(lines.id, parsed.id));
    return row ? lineNode(ctx, row) : null;
  }
  return null;
}

export const purchaseQueryResolvers = {
  inventoryPurchaseOrder: (_p: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) =>
    parseTypedGid(id, ORDER) ? resolvePurchaseNode(ctx, id) : null,
  inventoryPurchaseOrders: (_p: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) => purchasePage(ctx, args),
};
