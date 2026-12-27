import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { abandonedCheckoutCte, abandonedCheckoutSearch } from "../admin/abandoned-checkouts.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { tickBatch } from "../catalog/loaders.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { customers, discountCodes, media, products, variants, type Attribute, type DeliveryAddress } from "../db/schema.ts";
import { iso, money } from "../format.ts";
import { exponentsOf, parseRate, toShopMinor } from "../markets/convert.ts";
import { multiplyMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { placedLineNet, placedLineNetUnit } from "../money/shopify.ts";
import { mailingAddress } from "../orders/address.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, isUuid, parseAdminGid } from "./gids.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, checkBound, connection, cursorKey, encodeAdminCursor, paginate, type PageArgs } from "./paging.ts";
import { customerNode, mailingAddressNode, mediaNode, productNode, variantNode } from "./queries.ts";
import { searchId } from "./search.ts";
import { dateMatches, searchInSql } from "./sql-search.ts";

const kind = "AbandonedCheckout";
const lineKind = "AbandonedCheckoutLineItem";
type Args = SearchPageArgs & { savedSearchId?: string | null };
type Checkout = {
  checkout_id: string; created_at: Date; last_activity_at: Date; recovered_order_created_at: Date | null;
  customer_id: string | null; customer_redacted: boolean; note: string | null; delivery_address: DeliveryAddress | null;
  lines: SnapshotLine[]; attributes: Attribute[]; discount_codes: string[]; taxes_included: boolean;
  currency: string; shop_currency: string | null; exchange_rate: string; duty_minor: string;
  subtotal_minor: string; discount_minor: string; total_minor: string | null; tax_minor: string | null;
};

// Select the frozen prices and buyer fields explicitly. The merchant recovery view also
// contains provider IDs, email diagnostics and internal notes which have no place here.
const projection = sql`l.checkout_id, l.created_at, l.last_activity_at, l.recovered_order_created_at,
  l.customer_id, l.customer_redacted, l.note, l.delivery_address, l.lines, l.discount_codes,
  l.currency, l.subtotal_minor, l.discount_minor, l.total_minor, l.tax_minor,
  c.attributes, c.shop_currency, c.exchange_rate, c.duty_minor, c.taxes_included`;

function invalid(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function personal(ctx: AdminGraphqlCtx) {
  return ctx.canReadPii && (!ctx.credential.app || ctx.credential.app.scopes.has("read_customers"));
}

function visible(ctx: AdminGraphqlCtx, args: CountArgs) {
  if (args.savedSearchId != null) invalid("Saved searches are unavailable for abandoned checkouts.");
  const cutoff = ordersCutoff(ctx.credential);
  const filter = searchInSql(args.query, (key, op, value) => {
    switch (key) {
      case "created_at": return dateMatches(sql`l.created_at`, op, value);
      case "updated_at": return dateMatches(sql`l.last_activity_at`, op, value);
      case "id": {
        const id = searchId(value, kind);
        return isUuid(id) ? sql`l.checkout_id ${sql.raw(op)} ${id}::uuid` : sql`false`;
      }
      case "status": return sql`(case when l.ops_archived_at is null then 'open' else 'closed' end) = ${value.toLowerCase()}`;
      case "recovery_state": return sql`l.recovery_status = ${value.toLowerCase()}`;
      case "email_state": return sql`(case when l.email_status = 'failed' or l.ops_blocked_reason is not null
        then 'suppressed' else l.email_status end) = ${value.toLowerCase()}`;
    }
  }, (term) => abandonedCheckoutSearch(term, personal(ctx)));
  return and(sql`(nullif(trim(l.buyer_email), '') is not null or nullif(trim(l.buyer_phone), '') is not null)`,
    cutoff ? sql`l.created_at >= ${cutoff.toISOString()}::timestamptz` : undefined, filter)!;
}

function prices(row: Checkout) {
  const currency = row.currency.trim();
  const shop = row.shop_currency?.trim() ?? currency;
  const rate = parseRate(row.exchange_rate);
  const exponents = exponentsOf(currency, shop);
  return (value: bigint) => ({
    shopMoney: money(currency === shop ? value : toShopMinor(value, rate, exponents), shop),
    presentmentMoney: money(value, currency),
  });
}

// Keep each relation lazy. Selecting a nested field across all checkouts costs a
// single tenant-scoped query per relation, even across aliases and line pages.
function loaders(ctx: AdminGraphqlCtx) {
  return once(ctx, "abandoned-relations", async () => ({
    discountMethod: tickBatch(async (ids) => {
      const rows = await ctx.db.select({ id: discountCodes.id, method: discountCodes.method }).from(discountCodes)
        .where(and(eq(discountCodes.orgId, ctx.orgId), inArray(discountCodes.id, ids)));
      return new Map(rows.map((row) => [row.id, row.method]));
    }),
    image: tickBatch(async (ids) => {
      const rows = await ctx.db.select({ id: variants.id, productId: variants.productId, media, createdAt: products.createdAt })
        .from(variants)
        .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .innerJoin(media, and(eq(media.orgId, variants.orgId), eq(media.productId, products.id), eq(media.id, variants.mediaId)))
        .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, ids)));
      return new Map(rows.map((row) => [row.id, row]));
    }),
    customer: tickBatch(async (ids) => {
      const rows = await ctx.db.select().from(customers)
        .where(and(eq(customers.orgId, ctx.orgId), inArray(customers.id, ids), isNull(customers.redactedAt)));
      return new Map(rows.map((row) => [row.id, customerNode(ctx, row)]));
    }),
    product: tickBatch(async (ids) => {
      const rows = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.id, ids)));
      return new Map(rows.map((row) => [row.id, productNode(ctx, row)]));
    }),
    variant: tickBatch(async (ids) => {
      const rows = await ctx.db.select({ v: variants, p: products }).from(variants)
        .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
        .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, ids)));
      return new Map(rows.map(({ v, p }) => [v.id, variantNode(ctx, v, p)]));
    }),
  }));
}

async function itemImage(ctx: AdminGraphqlCtx, line: { variantId: string; productId: string | null }) {
  if (!line.productId || !line.variantId || (ctx.credential.app && !ctx.credential.app.scopes.has("read_products"))) return null;
  const target = await (await loaders(ctx)).image(line.variantId);
  return target?.productId === line.productId ? mediaNode(target.media, target.createdAt).preview.image : null;
}

function lineNode(ctx: AdminGraphqlCtx, row: Checkout, line: SnapshotLine) {
  const price = prices(row);
  const unitPriceMinor = BigInt(line.unitMinor);
  const quantity = line.quantity;
  const priced = { quantity, unitPriceMinor, discountMinor: BigInt(line.discountMinor) };
  // Allocation labels can be shared by a Function, an automatic discount and a
  // code. Prefer the method on the original rule when the rule still exists.
  const beforeCodes = () => once(ctx, "abandoned-prices:" + row.checkout_id + ":" + line.lineId, async () => {
    if (!line.allocations?.length || !row.discount_codes.length) return priced;
    const { discountMethod } = await loaders(ctx);
    const amounts = await Promise.all(line.allocations.map(async (allocation) => {
      const id = allocation.discountCodeId;
      if (!id || allocation.functionId) return BigInt(allocation.amountMinor);
      const method = await discountMethod(id);
      const code = method ? method === "code" : row.discount_codes.includes(allocation.code);
      return code ? 0n : BigInt(allocation.amountMinor);
    }));
    return { ...priced, discountMinor: sumMinor(amounts) };
  });
  return {
    __typename: lineKind, id: adminGid(lineKind, line.lineId), quantity,
    title: line.productTitle, variantTitle: line.variantTitle, sku: line.sku,
    customAttributes: personal(ctx) && !row.customer_redacted ? line.attributes ?? [] : [],
    image: () => itemImage(ctx, line),
    components: line.components?.map((part) => ({
      id: adminGid("AbandonedCheckoutLineItemComponent", part.variantId), title: part.productTitle,
      variantTitle: part.variantTitle, quantity: part.quantity, image: () => itemImage(ctx, part),
    })) ?? null,
    product: async () => line.productId ? (await loaders(ctx)).product(line.productId) : null,
    variant: async () => line.variantId ? (await loaders(ctx)).variant(line.variantId) : null,
    originalTotalPriceSet: price(multiplyMinor(unitPriceMinor, BigInt(quantity))),
    originalUnitPriceSet: price(unitPriceMinor),
    discountedTotalPriceSet: async () => price(placedLineNet(await beforeCodes())),
    discountedUnitPriceSet: async () => price(placedLineNetUnit(await beforeCodes())),
    discountedTotalPriceWithCodeDiscount: price(placedLineNet(priced)),
    discountedUnitPriceWithCodeDiscount: price(placedLineNetUnit(priced)),
  };
}

function checkoutNode(ctx: AdminGraphqlCtx, row: Checkout) {
  const id = row.checkout_id;
  const price = prices(row);
  const allow = personal(ctx) && !row.customer_redacted;
  const gross = BigInt(row.subtotal_minor);
  const discount = BigInt(row.discount_minor);
  const subtotal = subtractMinor(gross, discount);
  return {
    __typename: kind, id: adminGid(kind, id), name: "#" + id.slice(-8), defaultCursor: encodeAdminCursor(kind, id),
    createdAt: iso(row.created_at), updatedAt: iso(row.last_activity_at),
    completedAt: row.recovered_order_created_at ? iso(row.recovered_order_created_at) : null,
    customer: async () => allow && row.customer_id ? (await loaders(ctx)).customer(row.customer_id) : null,
    shippingAddress: () => allow ? mailingAddressNode(mailingAddress(row.delivery_address), id) : null,
    note: allow ? row.note ?? "" : "", customAttributes: allow ? row.attributes : [],
    lineItems: (args: PageArgs) => paginate(lineKind, row.lines, (line) => line.lineId, args, (line) => lineNode(ctx, row, line)),
    discountCodes: row.discount_codes, taxesIncluded: row.taxes_included, totalLineItemsPriceSet: price(gross),
    subtotalPriceSet: price(subtotal), totalDiscountSet: price(discount),
    totalPriceSet: price(BigInt(row.total_minor ?? row.subtotal_minor)),
    totalTaxSet: row.tax_minor == null ? null : price(BigInt(row.tax_minor)),
    totalDutiesSet: BigInt(row.duty_minor) ? price(BigInt(row.duty_minor)) : null,
  };
}

function orderColumn(ctx: AdminGraphqlCtx, args: Args): SQL {
  switch (args.sortKey) {
    case "CREATED_AT": return sql`l.created_at`;
    case "TOTAL_PRICE": return sql`coalesce(l.total_minor, l.subtotal_minor)`;
    case "CUSTOMER_NAME":
      if (!personal(ctx)) throw new GraphQLError("Customer access required.", { extensions: { code: "ACCESS_DENIED" } });
      return sql`case when l.customer_redacted then '' else lower(concat_ws(' ', l.customer_first_name, l.customer_last_name)) end`;
    case "RELEVANCE": {
      if (!args.query?.trim()) invalid("RELEVANCE requires a query.");
      const term = args.query.trim().toLowerCase().replace(/^#/, "");
      return sql`case when right(l.checkout_id::text, 8) = ${term} then 0
        when starts_with(right(l.checkout_id::text, 8), ${term}) then 1 else 2 end`;
    }
    default: return sql`l.checkout_id`;
  }
}

async function checkoutPage(ctx: AdminGraphqlCtx, args: Args) {
  checkBound("first", args.first);
  checkBound("last", args.last);
  const last = args.first == null && args.last != null;
  const limit = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const direction = Boolean(args.reverse) !== last ? sql`desc` : sql`asc`;
  const bound = (raw: string | null | undefined, less: boolean) => {
    if (!raw) return;
    const id = cursorKey(kind, raw);
    if (!isUuid(id)) invalid("Invalid abandoned checkout cursor.");
    return sql`(l.sort_value, l.checkout_id) ${less ? sql`<` : sql`>`}
      (select sort_value, checkout_id from matching where checkout_id = ${id}::uuid)`;
  };
  const seek = and(bound(args.after, !!args.reverse), bound(args.before, !args.reverse));
  const { rows } = await ctx.db.execute<Checkout>(sql`
    ${abandonedCheckoutCte(ctx.orgId)},
    matching as (select l.*, ${orderColumn(ctx, args)} as sort_value from listed l where ${visible(ctx, args)})
    select ${projection} from matching l
    join base.cm__checkouts c on c.org_id = ${ctx.orgId} and c.id = l.checkout_id
    ${seek ? sql`where ${seek}` : sql``}
    order by l.sort_value ${direction}, l.checkout_id ${direction} limit ${limit + 1}`);
  const more = rows.length > limit;
  let page = rows.slice(0, limit);
  if (last) page.reverse();
  const trim = !last && args.last != null && page.length > args.last;
  if (trim) page = page.slice(page.length - args.last!);
  return connection(kind, page, (row) => row.checkout_id, (row) => checkoutNode(ctx, row),
    Boolean(args.before) || (!last && more), Boolean(args.after) || (last && more) || trim);
}

export async function resolveAbandonedCheckoutNode(ctx: AdminGraphqlCtx, rawId: string) {
  const parsed = parseAdminGid(rawId);
  if (!parsed || !isUuid(parsed.id) || ![kind, lineKind].includes(parsed.type)) return null;
  const byLine = parsed.type === lineKind;
  // Only the latest checkout for a cart is visible. Batch direct ID lookups to
  // avoid repeating that classification for every entry in a nodes query.
  const load = await once(ctx, "abandoned-node:" + parsed.type, async () => tickBatch(async (ids) => {
    const target = byLine ? sql`exists (select 1 from jsonb_array_elements(l.lines) item
      where ${inArray(sql`item->>'lineId'`, ids)})` : inArray(sql`l.checkout_id`, ids);
    const { rows } = await ctx.db.execute<Checkout>(sql`${abandonedCheckoutCte(ctx.orgId)}
      select ${projection} from listed l
      join base.cm__checkouts c on c.org_id = ${ctx.orgId} and c.id = l.checkout_id
      where ${visible(ctx, {})} and ${target}`);
    const nodes = new Map<string, ReturnType<typeof checkoutNode> | ReturnType<typeof lineNode>>();
    const wanted = new Set(ids);
    for (const row of rows) {
      if (!byLine) nodes.set(row.checkout_id, checkoutNode(ctx, row));
      else for (const line of row.lines) if (wanted.has(line.lineId)) nodes.set(line.lineId, lineNode(ctx, row, line));
    }
    return nodes;
  }));
  return await load(parsed.id) ?? null;
}

export const abandonedQueryResolvers = {
  abandonedCheckouts: (_parent: unknown, args: Args, ctx: AdminGraphqlCtx) => checkoutPage(ctx, args),
  abandonedCheckoutsCount: async (_parent: unknown, args: CountArgs, ctx: AdminGraphqlCtx) => {
    const { limit = 10_000 } = args;
    if (limit != null && limit < 0) invalid("Count limit must be non-negative.");
    const { rows } = await ctx.db.execute<{ n: number }>(sql`${abandonedCheckoutCte(ctx.orgId)}
      select count(*)::int as n from (select 1 from listed l where ${visible(ctx, args)}
      ${limit == null ? sql`` : sql`limit ${limit + 1}`}) matching`);
    return countResult(rows[0].n, args);
  },
};
