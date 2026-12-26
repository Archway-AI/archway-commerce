import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { derivedLegacyId } from "../admin-graphql/gids.ts";
import { draftOrders as drafts, products, variants } from "../db/schema.ts";
import { gid, iso, money, parseGid } from "../format.ts";
import { draftGrossAmounts } from "../money/draft.ts";
import { multiplyMinor, shareMinorRounded, subtractMinor } from "../money/money.ts";
import { allocateDiscount, type DraftRow } from "../orders/drafts.ts";
import {
  connection, customerNode, decode, loadCustomer, loadOrderById, once, orderNode, plainId,
  type AccountCtx, type PageArgs,
} from "./account.ts";

// An email is a delivery address, never proof of ownership. An explicitly assigned draft may also carry a different customer's email.
function ownDraft({ principal }: AccountCtx) {
  return and(eq(drafts.orgId, principal.orgId), eq(drafts.customerId, principal.customerId));
}

function draftId(id: string) {
  const parsed = parseGid(plainId(id));
  if (parsed?.type !== "DraftOrder" || parsed.id.length > 19) return null;
  const legacy = BigInt(parsed.id);
  return legacy <= 9223372036854775807n ? legacy : null;
}

export async function draftOrderForAccount(ctx: AccountCtx, id: string) {
  const legacy = draftId(id);
  if (legacy === null) return null;
  return once(ctx, `draft:${legacy}`, async () => {
    const [row] = await ctx.db.select().from(drafts).where(and(ownDraft(ctx), eq(drafts.legacyId, legacy))).limit(1);
    return row ? draftNode(ctx, row) : null;
  });
}

const sortColumns = { ID: drafts.legacyId, NUMBER: drafts.number, STATUS: drafts.status, TOTAL_PRICE: drafts.totalMinor, UPDATED_AT: drafts.updatedAt };

export async function draftOrdersForAccount(ctx: AccountCtx, args: PageArgs & { sortKey?: string | null; query?: string | null }) {
  const column = sortColumns[args.sortKey as keyof typeof sortColumns] ?? drafts.legacyId;
  const filters = (args.query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean).map((term) => {
    if (term.startsWith("status:")) return sql`${drafts.status} = ${term.slice(7)}`;
    const number = term.replace(/^(?:name:)?#?d?/, "");
    return sql`${drafts.number}::text = ${number}`;
  });
  const where = and(ownDraft(ctx), ...filters);
  const boundary = async (cursor?: string | null) => {
    const legacy = draftId(decode(cursor) ?? "");
    if (legacy === null) return;
    const [row] = await ctx.db.select({ value: sql<string>`${column}::text`, number: drafts.number }).from(drafts)
      .where(and(where, eq(drafts.legacyId, legacy))).limit(1);
    return row;
  };
  const [after, before] = await Promise.all([boundary(args.after), boundary(args.before)]);
  const backward = args.first == null && args.last != null;
  const sort = Boolean(args.reverse) !== backward ? desc : asc;
  const limit = Math.min(250, Math.max(0, args.first ?? args.last ?? 250));
  const rows = await ctx.db.select().from(drafts).where(and(where,
    after && sql`(${column}, ${drafts.number}) ${args.reverse ? sql`<` : sql`>`} (${after.value}, ${after.number})`,
    before && sql`(${column}, ${drafts.number}) ${args.reverse ? sql`>` : sql`<`} (${before.value}, ${before.number})`,
  )).orderBy(sort(column), sort(drafts.number)).limit(limit + 1);
  const overflow = rows.length > limit;
  if (overflow) rows.pop();
  if (backward) rows.reverse();
  const page = connection(rows.map((d) => draftNode(ctx, d)), backward ? {} : { last: args.last }, (node) => node.id);
  page.pageInfo.hasPreviousPage ||= !!after || (backward && overflow);
  page.pageInfo.hasNextPage ||= !!before || (!backward && overflow);
  return page;
}

function draftNode(ctx: AccountCtx, d: DraftRow) {
  const m = (amount: bigint) => money(amount, d.currency);
  const gross = draftGrossAmounts(d);
  const customer = async (): Promise<unknown> => {
    const c = await loadCustomer(ctx);
    return c ? customerNode(ctx, c) : null;
  };
  const completed = () => d.completedOrderId ? loadOrderById(ctx, d.completedOrderId) : null;
  const catalog = () => once(ctx, `draft-catalog:${d.id}`, async () => {
    const ids = d.lines.flatMap((line) => line.variantId ? [line.variantId] : []);
    const rows = ids.length ? await ctx.db.select({
      id: variants.id, grams: variants.weightGrams, taxable: variants.taxable, vendor: products.vendor,
    }).from(variants).innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .where(and(eq(variants.orgId, ctx.principal.orgId), inArray(variants.id, ids))) : [];
    return new Map(rows.map((row) => [row.id, row]));
  });
  const discount = d.discountMinor > 0n ? {
    __typename: "ManualDiscountApplication", allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM",
    title: "Discount", value: { __typename: "MoneyV2", ...m(d.discountMinor) },
  } : null;
  const applied = discount ? [{ discountApplicationType: "MANUAL", targetType: "LINE_ITEM", discountValue: discount.value }] : [];
  const lines = () => once(ctx, `draft-lines:${d.id}`, async () => {
    const byVariant = await catalog();
    const totals = d.lines.map((line) => multiplyMinor(BigInt(line.unitPriceMinor), BigInt(line.quantity)));
    const shares = allocateDiscount(totals, d.discountMinor);
    return d.lines.map((line, i) => {
      const variant = line.variantId ? byVariant.get(line.variantId) : null;
      const variantTitle = line.variantTitle && line.variantTitle !== "Default Title" ? line.variantTitle : null;
      const net = subtractMinor(totals[i], shares[i]);
      return {
        id: gid("DraftOrderLineItem", derivedLegacyId(`${d.id}:${i}`)), title: line.title, variantTitle, presentmentVariantTitle: variantTitle,
        name: variantTitle ? `${line.title} - ${variantTitle}` : line.title, sku: line.sku, quantity: line.quantity,
        vendor: variant?.vendor, taxable: variant?.taxable ?? true, requiresShipping: line.requiresShipping,
        weight: variant?.grams != null ? { unit: "GRAMS", value: variant.grams } : null,
        originalUnitPrice: m(BigInt(line.unitPriceMinor)), originalTotal: m(totals[i]), discountedTotal: m(net),
        approximateDiscountedUnitPrice: m(shareMinorRounded(net, 1n, BigInt(line.quantity))),
        discountAllocations: shares[i] > 0n ? [{ allocatedAmount: m(shares[i]), discountApplication: discount }] : [],
        discountInformation: { totalDiscount: m(shares[i]) },
      };
    });
  });
  return {
    __typename: "DraftOrder", id: gid("DraftOrder", d.legacyId), name: `#D${d.number}`, status: d.status.toUpperCase(),
    createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt), currencyCode: d.currency, customer, purchasingEntity: customer,
    email: async () => d.email === (await loadCustomer(ctx))?.email ? d.email : null,
    contactExists: true, requiresShipping: d.lines.some((l) => l.requiresShipping),
    // Reassignment can retain another buyer's addresses and note. Completion can copy them to the order.
    shippingAddress: null, billingAddress: null,
    order: async () => {
      const order = await completed();
      return order ? { ...orderNode(ctx, order), shippingAddress: null, billingAddress: null, note: null } : null;
    },
    invoiceUrl: async () => d.paymentUrl && (await completed())?.financialStatus === "pending" ? d.paymentUrl : null,
    taxExempt: async () => d.taxExempt || !!(await loadCustomer(ctx))?.taxExempt, taxesIncluded: d.taxesIncluded,
    totalPrice: m(d.totalMinor), totalTax: m(d.taxMinor), amountDueNow: m(d.totalMinor), amountDueLater: m(0n),
    subtotalPrice: m(subtractMinor(gross.subtotalMinor, d.discountMinor)), subtotalPriceBeforeDiscounts: m(gross.subtotalMinor),
    legacySubtotalWithoutFees: m(subtractMinor(gross.subtotalMinor, d.discountMinor)),
    totalLineItemsPrice: m(gross.subtotalMinor), totalShippingPrice: m(gross.shippingMinor), totalDiscountedShipping: m(gross.shippingMinor),
    discountApplications: (args: PageArgs) => connection(discount ? [discount] : [], args, () => "manual"),
    discountInformation: {
      totalDiscounts: m(d.discountMinor), appliedDiscount: discount ? { discountValue: discount.value } : null,
      allAppliedDiscounts: applied, allOrderLevelAppliedDiscounts: applied,
    },
    lineItems: async (args: PageArgs) => connection(await lines(), args, (node) => node.id),
    lineItemsSummary: { lineItemCount: d.lines.length, totalQuantityOfLineItems: d.lines.reduce((n, l) => n + l.quantity, 0) },
    totalWeight: async () => {
      const byVariant = await catalog();
      return String(d.lines.reduce((n, l) => n + (l.variantId ? byVariant.get(l.variantId)?.grams ?? 0 : 0) * l.quantity, 0));
    },
  };
}
