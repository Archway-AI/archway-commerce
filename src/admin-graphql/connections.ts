import { and, eq, gte, isNull, or, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { ordersCutoff } from "../apps/guard.ts";
import { emailState } from "../customer/consent.ts";
import { customers, inventoryLevels, orderLines, orders, products, variants } from "../db/schema.ts";
import { personalFilter } from "../governance/pii.ts";
import { keptReturnFees, shopifyTotalSql } from "../orders/imported-refunds.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { paginateInSql } from "./paging.ts";
import type { PageArgs, PageSort } from "./paging.ts";
import { anyTextMatches, boolMatches, dateMatches, idMatches, numberMatches, searchInSql, tagMatches, textMatches } from "./sql-search.ts";

export type SearchPageArgs = PageArgs & { query?: string | null; sortKey?: string | null };

const alphabetical = (column: SQLWrapper) => sql`${column} collate "und-x-icu"`;
// Existing cursors were ordered by JavaScript Date values, with an ID or order number breaking millisecond ties.
const atMillisecond = (column: SQLWrapper) => sql`date_trunc('milliseconds', ${column})`;

const fulfillmentAliases = new Map([
  ["unshipped", "unfulfilled"],
  ["shipped", "fulfilled"],
  ["partially_fulfilled", "partial"],
]);

const orderSort: Record<string, PageSort> = {
  CREATED_AT: { columns: [atMillisecond(orders.createdAt), orders.number] },
  PROCESSED_AT: { columns: [atMillisecond(orders.placedAt), orders.number] },
  UPDATED_AT: { columns: [atMillisecond(orders.updatedAt), orders.number] },
  ORDER_NUMBER: { columns: [orders.number] },
  TOTAL_PRICE: { columns: [orders.totalMinor, orders.number] },
  CURRENT_TOTAL_PRICE: { columns: [orders.totalMinor, orders.number] },
  FINANCIAL_STATUS: { columns: [alphabetical(orders.financialStatus), orders.number] },
  FULFILLMENT_STATUS: { columns: [alphabetical(orders.fulfillmentStatus), orders.number] },
  ID: { columns: [orders.legacyId] },
};

function orderFilter(ctx: AdminGraphqlCtx, query?: string | null, customerId?: string) {
  const name = sql`coalesce(${orders.displayName}, '#' || ${orders.number})`;
  const matchingSku = (value: string, prefix: boolean, exact: boolean) => sql`exists (
    select 1 from ${orderLines}
    where ${orderLines.orgId} = ${orders.orgId} and ${orderLines.orderId} = ${orders.id}
      and ${textMatches(orderLines.sku, value, prefix, exact)}
  )`;
  const matchingCustomer = (predicate: SQLWrapper) => sql`exists (
    select 1 from ${customers}
    where ${customers.orgId} = ${orders.orgId} and ${customers.id} = ${orders.customerId} and ${predicate}
  )`;

  const search = searchInSql(query, (field, op, value, prefix) => {
    switch (field) {
      case "name": return or(textMatches(name, value, prefix), textMatches(sql`${orders.number}::text`, value, prefix, true));
      case "status": return value.toLowerCase() === "any" ? sql`true` : textMatches(orders.status, value, prefix, true);
      case "financial_status": return textMatches(orders.financialStatus, value, prefix, true);
      case "fulfillment_status": return textMatches(orders.fulfillmentStatus, fulfillmentAliases.get(value.toLowerCase()) ?? value, prefix, true);
      case "tag": return tagMatches(orders.tags, value, prefix);
      case "email": return personalFilter(ctx.canReadPii, textMatches(orders.email, value, prefix, !prefix));
      case "sku": return matchingSku(value, prefix, !prefix);
      case "customer_id": return matchingCustomer(idMatches(customers.legacyId, customers.id, value, "Customer", op));
      case "id": return idMatches(orders.legacyId, orders.id, value, "Order", op);
      case "created_at": return dateMatches(orders.createdAt, op, value);
      case "processed_at": return dateMatches(orders.placedAt, op, value);
      case "updated_at": return dateMatches(orders.updatedAt, op, value);
    }
  }, (value, prefix) => or(
    textMatches(name, value, prefix),
    tagMatches(orders.tags, value, prefix),
    matchingSku(value, prefix, false),
    personalFilter(ctx.canReadPii, textMatches(orders.email, value, prefix)),
    personalFilter(ctx.canReadPii, matchingCustomer(sql`${customers.redactedAt} is null and ${textMatches(
      sql`concat_ws(' ', nullif(${customers.firstName}, ''), nullif(${customers.lastName}, ''))`, value, prefix,
    )}`)),
  ));

  const since = ordersCutoff(ctx.credential);
  const scope = and(eq(orders.orgId, ctx.orgId), since ? gte(orders.createdAt, since) : undefined) as SQL;
  const predicate = and(customerId === undefined ? undefined : eq(orders.customerId, customerId), search);
  return { scope, predicate, filter: and(scope, predicate) };
}

export async function orderPage<N>(ctx: AdminGraphqlCtx, args: SearchPageArgs, map: (order: typeof orders.$inferSelect) => N, customerId?: string) {
  const { scope, predicate } = orderFilter(ctx, args.query, customerId);
  // TOTAL_PRICE is the total each order shows (totalPriceSet): an imported order's holds the fees its returns kept. A shop with none keeps the stored total.
  const sort = args.sortKey === "TOTAL_PRICE" && await keptReturnFees(ctx.db, ctx.orgId) ? { columns: [shopifyTotalSql(orders), orders.number] } as PageSort
    : orderSort[args.sortKey ?? ""] ?? { columns: [atMillisecond(orders.createdAt), orders.number], descending: true };
  return paginateInSql(ctx.db, orders, "Order", scope, predicate, sort, args, map);
}

const inventoryTotal = sql`(
  select coalesce(sum(${inventoryLevels.onHand} - ${inventoryLevels.committed} - ${inventoryLevels.reserved}), 0)
  from ${variants}
  join ${inventoryLevels} on ${inventoryLevels.orgId} = ${variants.orgId} and ${inventoryLevels.variantId} = ${variants.id}
  where ${variants.orgId} = ${products.orgId} and ${variants.productId} = ${products.id}
)`;

const productSort: Record<string, SQLWrapper> = {
  TITLE: alphabetical(products.title),
  CREATED_AT: atMillisecond(products.createdAt),
  UPDATED_AT: atMillisecond(products.updatedAt),
  PUBLISHED_AT: sql`coalesce(${atMillisecond(products.publishedAt)}, 'epoch'::timestamptz)`,
  VENDOR: alphabetical(products.vendor),
  PRODUCT_TYPE: alphabetical(products.productType),
  INVENTORY_TOTAL: inventoryTotal,
};

function productFilter(ctx: AdminGraphqlCtx, query?: string | null) {
  const matchingVariant = (column: SQLWrapper, value: string, prefix: boolean, exact: boolean) => sql`exists (
    select 1 from ${variants}
    where ${variants.orgId} = ${products.orgId} and ${variants.productId} = ${products.id}
      and ${textMatches(column, value, prefix, exact)}
  )`;
  const search = searchInSql(query, (field, op, value, prefix) => {
    switch (field) {
      case "title": return textMatches(products.title, value, prefix);
      case "handle": return textMatches(products.handle, value, prefix, true);
      case "status": return textMatches(products.status, value, prefix, true);
      case "vendor": return textMatches(products.vendor, value, prefix, !prefix);
      case "product_type": return textMatches(products.productType, value, prefix, !prefix);
      case "tag": return tagMatches(products.tags, value, prefix);
      case "sku": return matchingVariant(variants.sku, value, prefix, !prefix);
      case "barcode": return matchingVariant(variants.barcode, value, prefix, !prefix);
      case "id": return idMatches(products.legacyId, products.id, value, "Product", op);
      case "gift_card": return boolMatches(products.isGiftCard, value);
      case "inventory_total": return numberMatches(inventoryTotal, op, value);
      case "created_at": return dateMatches(products.createdAt, op, value);
      case "updated_at": return dateMatches(products.updatedAt, op, value);
      case "published_at": return dateMatches(products.publishedAt, op, value);
    }
  }, (value, prefix) => or(
    anyTextMatches([products.title, products.handle, products.vendor, products.productType], value, prefix),
    tagMatches(products.tags, value, prefix),
    matchingVariant(variants.sku, value, prefix, false),
  ));

  return search;
}

export function productPage<N>(ctx: AdminGraphqlCtx, args: SearchPageArgs, map: (product: typeof products.$inferSelect) => N, publication?: SQL) {
  const filter = and(productFilter(ctx, args.query), publication);
  const column = productSort[args.sortKey ?? ""];
  const sort: PageSort = { columns: column ? [column, products.legacyId] : [products.legacyId] };
  return paginateInSql(ctx.db, products, "Product", eq(products.orgId, ctx.orgId), filter, sort, args, map);
}

function customerFilter(ctx: AdminGraphqlCtx, query?: string | null) {
  const pii = (predicate: SQLWrapper | undefined) => personalFilter(ctx.canReadPii, sql`${customers.redactedAt} is null and (${predicate})`);
  const search = searchInSql(query, (field, op, value, prefix) => {
    switch (field) {
      case "email": return pii(textMatches(customers.email, value, prefix, !prefix));
      case "first_name": return pii(textMatches(customers.firstName, value, prefix));
      case "last_name": return pii(textMatches(customers.lastName, value, prefix));
      case "phone": return pii(textMatches(customers.phone, value, prefix));
      case "tag": case "tags": return tagMatches(customers.tags, value, prefix);
      case "tax_exempt": return boolMatches(customers.taxExempt, value);
      case "accepts_marketing": return boolMatches(customers.acceptsMarketing, value);
      case "email_marketing_state": return prefix ? textMatches(emailState, value, true) : eq(emailState, value.toLowerCase());
      case "id": return idMatches(customers.legacyId, customers.id, value, "Customer", op);
      case "created_at": return dateMatches(customers.createdAt, op, value);
      case "updated_at": return dateMatches(customers.updatedAt, op, value);
    }
  }, (value, prefix) => or(
    tagMatches(customers.tags, value, prefix),
    pii(anyTextMatches([customers.email, customers.firstName, customers.lastName, customers.phone], value, prefix)),
  ));

  return search;
}

export function customerPage<N>(ctx: AdminGraphqlCtx, args: SearchPageArgs, map: (customer: typeof customers.$inferSelect) => N) {
  const filter = customerFilter(ctx, args.query);
  const name = alphabetical(sql`case when ${isNull(customers.redactedAt)} then concat(${customers.firstName}, ' ', ${customers.lastName}) else '' end`);
  const sortBy: Record<string, SQLWrapper | undefined> = {
    CREATED_AT: atMillisecond(customers.createdAt),
    UPDATED_AT: atMillisecond(customers.updatedAt),
    NAME: ctx.canReadPii ? name : undefined,
  };
  const column = sortBy[args.sortKey ?? ""];
  const sort: PageSort = { columns: column ? [column, customers.legacyId] : [customers.legacyId] };
  return paginateInSql(ctx.db, customers, "Customer", eq(customers.orgId, ctx.orgId), filter, sort, args, map);
}

const variantInventory = sql`(
  select coalesce(sum(${inventoryLevels.onHand} - ${inventoryLevels.committed} - ${inventoryLevels.reserved}), 0)
  from ${inventoryLevels}
  where ${inventoryLevels.orgId} = ${variants.orgId} and ${inventoryLevels.variantId} = ${variants.id}
)`;
const parentProduct = sql`${products.orgId} = ${variants.orgId} and ${products.id} = ${variants.productId}`;

function variantFilter(ctx: AdminGraphqlCtx, query?: string | null) {
  const parent = (predicate: SQLWrapper) => sql`exists (select 1 from ${products} where ${parentProduct} and ${predicate})`;
  const search = searchInSql(query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(variants.legacyId, variants.id, value, "ProductVariant", op);
      case "product_id": return parent(idMatches(products.legacyId, products.id, value, "Product", op));
      case "created_at": case "updated_at": return unsupported("Variant timestamps are unavailable.");
      case "title": return textMatches(variants.title, value, prefix);
      case "product_title": return parent(textMatches(products.title, value, prefix));
      case "product_type": return parent(textMatches(products.productType, value, prefix, !prefix));
      case "vendor": return parent(textMatches(products.vendor, value, prefix, !prefix));
      case "tag": return parent(tagMatches(products.tags, value, prefix));
      case "sku": return textMatches(variants.sku, value, prefix, !prefix);
      case "barcode": return textMatches(variants.barcode, value, prefix, !prefix);
      case "inventory_quantity": return numberMatches(variantInventory, op, value);
      case "taxable": return boolMatches(variants.taxable, value);
    }
  }, (value, prefix) => or(
    anyTextMatches([variants.title, variants.sku, variants.barcode], value, prefix),
    parent(textMatches(products.title, value, prefix)),
  ));
  return search;
}

const variantSort: Record<string, SQLWrapper> = {
  FULL_TITLE: alphabetical(sql`(select concat_ws(' ', ${products.title}, ${variants.title}) from ${products} where ${parentProduct})`),
  INVENTORY_POLICY: variants.inventoryPolicy,
  INVENTORY_QUANTITY: variantInventory,
  NAME: alphabetical(variants.title),
  POSITION: variants.position,
  SKU: alphabetical(sql`coalesce(${variants.sku}, '')`),
  TITLE: alphabetical(variants.title),
};

function unsupported(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

export function variantPage(ctx: AdminGraphqlCtx, args: SearchPageArgs & { parentQuery?: string }) {
  const filter = args.parentQuery == null ? variantFilter(ctx, args.query) :
    sql`exists (select 1 from ${products} where ${parentProduct} and ${and(eq(products.orgId, ctx.orgId), productFilter(ctx, args.parentQuery))})`;
  const column = variantSort[args.sortKey ?? ""];
  if (args.sortKey && args.sortKey !== "ID" && !column) unsupported(`Unsupported variant sort key: ${args.sortKey}.`);
  const sort: PageSort = { columns: column ? [column, variants.legacyId] : [variants.legacyId] };
  return paginateInSql(ctx.db, variants, "ProductVariant", eq(variants.orgId, ctx.orgId), filter, sort, args, (v) => v);
}

export type CountArgs = { query?: string | null; limit?: number | null; savedSearchId?: string | null };

function countLimit({ limit = 10_000, savedSearchId }: CountArgs) {
  if (savedSearchId != null) unsupported("Saved searches are unavailable for counts.");
  if (limit != null && limit < 0) unsupported("Count limit must be non-negative.");
  return limit;
}

export function countResult(count: number, args: CountArgs) {
  const limit = countLimit(args);
  return limit != null && count > limit ? { count: limit, precision: "AT_LEAST" } : { count, precision: "EXACT" };
}

/** Count the same rows as the corresponding connection. Stop after one extra row
 * so a page exactly at the requested limit can still return an exact count. */
export async function resourceCount(ctx: AdminGraphqlCtx, resource: "products" | "variants" | "customers" | "orders", args: CountArgs, publication?: SQL) {
  const table = { products, variants, customers, orders }[resource];
  const filter = resource === "orders" ? orderFilter(ctx, args.query).filter
    : resource === "products" ? and(eq(products.orgId, ctx.orgId), productFilter(ctx, args.query), publication)
    : resource === "variants" ? and(eq(variants.orgId, ctx.orgId), variantFilter(ctx, args.query))
    : and(eq(customers.orgId, ctx.orgId), customerFilter(ctx, args.query));
  const limit = countLimit(args);
  const rows = ctx.db.select({ id: table.id }).from(table).where(filter);
  if (limit != null) rows.limit(limit + 1);
  const [result] = await ctx.db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(rows.as("matching"));
  return countResult(result.n, args);
}
