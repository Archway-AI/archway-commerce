import { and, count, eq, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { assertKnownKeys, UserError } from "../admin/input.ts";
import { customers, draftOrders } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { personalFilter } from "../governance/pii.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { CurrencyError } from "../money/currencies.ts";
import { draftGrossAmounts } from "../money/draft.ts";
import { minorAsNumber, multiplyMinor, subtractMinor, toMinor } from "../money/money.ts";
import { draftInput } from "../orders/drafts.ts";
import type { DraftRow } from "../orders/drafts.ts";
import { countResult } from "./connections.ts";
import type { CountArgs, SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { derivedLegacyId, moneyBag, parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { encodeAdminCursor, paginate, paginateInSql } from "./paging.ts";
import type { PageArgs, PageSort } from "./paging.ts";
import { findCustomerByGid, findVariantByGid, loadShopRow, mailingAddressNode, resolveNodeById } from "./queries.ts";
import { dateMatches, idMatches, searchInSql, tagMatches, textMatches } from "./sql-search.ts";

async function findDraft(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "DraftOrder");
  if (!id) return null;
  const target = id.kind === "legacy" ? eq(draftOrders.legacyId, id.legacyId) : eq(draftOrders.id, id.id);
  const [row] = await ctx.db.select().from(draftOrders).where(and(eq(draftOrders.orgId, ctx.orgId), target));
  return row ?? null;
}

function draftNode(ctx: AdminGraphqlCtx, draft: DraftRow) {
  const currency = draft.currency.trim();
  const bag = (amount: bigint) => moneyBag(amount, currency);
  const { subtotalMinor, shippingMinor } = draftGrossAmounts(draft);
  const discount = bag(draft.discountMinor);
  const ref = (type: string, id: string | null) => id ? resolveNodeById(ctx, gid(type, id)) : null;
  return {
    __typename: "DraftOrder",
    id: gid("DraftOrder", draft.legacyId),
    legacyResourceId: String(draft.legacyId),
    defaultCursor: encodeAdminCursor("DraftOrder", String(draft.legacyId)),
    name: `#D${draft.number}`,
    status: draft.status.toUpperCase(),
    createdAt: iso(draft.createdAt),
    updatedAt: iso(draft.updatedAt),
    completedAt: draft.completedAt ? iso(draft.completedAt) : null,
    order: () => ref("Order", draft.completedOrderId),
    customer: () => ctx.canReadPii ? ref("Customer", draft.customerId) : null,
    email: ctx.canReadPii ? draft.email : null,
    note2: ctx.canReadPii ? draft.note : null,
    shippingAddress: () => ctx.canReadPii ? mailingAddressNode(draft.shippingAddress, derivedLegacyId(`draft-ship:${draft.id}`)) : null,
    billingAddress: () => ctx.canReadPii ? mailingAddressNode(draft.billingAddress, derivedLegacyId(`draft-bill:${draft.id}`)) : null,
    shippingLine: draft.shippingTitle ? { id: gid("ShippingLine", derivedLegacyId(`draft-shipping:${draft.id}`)), title: draft.shippingTitle } : null,
    tags: draft.tags,
    currencyCode: currency,
    presentmentCurrencyCode: currency,
    taxExempt: draft.taxExempt,
    taxesIncluded: draft.taxesIncluded,
    appliedDiscount: draft.discountMinor ? { valueType: "FIXED_AMOUNT", value: Number(discount.shopMoney.amount), amountSet: discount } : null,
    totalQuantityOfLineItems: draft.lines.reduce((sum, line) => sum + line.quantity, 0),
    // The engine stores one order discount. It does not change an individual item's quoted price.
    lineItemsSubtotalPrice: bag(subtotalMinor),
    totalLineItemsPriceSet: bag(subtotalMinor),
    subtotalPriceSet: bag(subtractMinor(subtotalMinor, draft.discountMinor)),
    totalDiscountsSet: discount,
    totalShippingPriceSet: bag(shippingMinor),
    totalTaxSet: bag(draft.taxMinor),
    totalPriceSet: bag(draft.totalMinor),
    lineItems: (args: PageArgs) => paginate("DraftOrderLineItem", draftLines(draft), item => item.key, args, item => lineNode(ctx, draft, item)),
  };
}

// Lines are embedded in the draft. Carry the parent in the GID so node(id:) can seek one shop-scoped row.
function draftLines(draft: DraftRow) {
  return draft.lines.map((line, index) => ({
    line, key: derivedLegacyId(`draft-line:${draft.id}:${index}:${line.variantId ?? line.title}`),
  }));
}

function lineNode(ctx: AdminGraphqlCtx, draft: DraftRow, { line, key }: ReturnType<typeof draftLines>[number]) {
  const bag = (amount: bigint) => moneyBag(amount, draft.currency.trim());
  const ref = (type: string, id: string | null) => id ? resolveNodeById(ctx, gid(type, id)) : null;
  const unit = bag(BigInt(line.unitPriceMinor));
  const original = multiplyMinor(BigInt(line.unitPriceMinor), BigInt(line.quantity));
  const lineDiscount = BigInt(line.discountMinor);
  return {
    __typename: "DraftOrderLineItem",
    id: `${gid("DraftOrderLineItem", key)}?draft_order_id=${draft.legacyId}`,
    name: line.variantTitle && line.variantTitle !== "Default Title" ? `${line.title} - ${line.variantTitle}` : line.title,
    title: line.title, variantTitle: line.variantTitle || null, quantity: line.quantity, sku: line.sku,
    requiresShipping: line.requiresShipping, custom: !line.variantId,
    customAttributes: ctx.canReadPii ? line.attributes ?? [] : [],
    product: () => ref("Product", line.productId),
    variant: () => ref("ProductVariant", line.variantId),
    originalUnitPriceWithCurrency: line.variantId ? null : unit.presentmentMoney,
    originalUnitPriceSet: unit,
    originalTotalSet: bag(original),
    totalDiscountSet: bag(lineDiscount),
    discountedTotalSet: bag(subtractMinor(original, lineDiscount)),
  };
}

export async function resolveDraftOrderNode(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseAdminGid(rawId);
  if (id?.type === "DraftOrderLineItem") {
    const parent = id.query.get("draft_order_id");
    if (!parent || !/^\d+$/.test(parent)) return null;
    const draft = await findDraft(ctx, gid("DraftOrder", parent));
    if (!draft) return null;
    const item = draftLines(draft).find(item => item.key === id.id);
    return item ? lineNode(ctx, draft, item) : null;
  }
  const row = await findDraft(ctx, rawId);
  return row ? draftNode(ctx, row) : null;
}

function unsupported(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

const customerMatch = and(eq(customers.orgId, draftOrders.orgId), eq(customers.id, draftOrders.customerId));
const customerName = sql`coalesce((select concat_ws(' ', ${customers.firstName}, ${customers.lastName})
  from ${customers} where ${customerMatch} and ${customers.redactedAt} is null), '')`;

function draftFilter(ctx: AdminGraphqlCtx, args: CountArgs) {
  if (args.savedSearchId != null) unsupported("Saved searches are unavailable for draft orders.");
  const name = sql`'#D' || ${draftOrders.number}`;
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "name": return textMatches(name, value, prefix);
      case "tag": return tagMatches(draftOrders.tags, value, prefix);
      case "status": return textMatches(draftOrders.status, value.toLowerCase() === "open_and_invoice_sent" ? "open" : value, prefix, true);
      case "id": return idMatches(draftOrders.legacyId, draftOrders.id, value, "DraftOrder", op);
      case "created_at": return dateMatches(draftOrders.createdAt, op, value);
      case "updated_at": return dateMatches(draftOrders.updatedAt, op, value);
      case "email": return personalFilter(ctx.canReadPii, textMatches(draftOrders.email, value, prefix, true));
      case "customer_id": return personalFilter(ctx.canReadPii, sql`exists (
        select 1 from ${customers} where ${customerMatch} and ${customers.redactedAt} is null
        and ${idMatches(customers.legacyId, customers.id, value, "Customer", op)})`);
      default: unsupported(`Unsupported draft order filter: ${field}.`);
    }
  }, (value, prefix) => or(
    textMatches(name, value, prefix), tagMatches(draftOrders.tags, value, prefix),
    personalFilter(ctx.canReadPii, textMatches(draftOrders.email, value, prefix)),
    personalFilter(ctx.canReadPii, textMatches(customerName, value, prefix)),
  ));
  return and(eq(draftOrders.orgId, ctx.orgId), search);
}

const sortColumns: Record<string, SQLWrapper> = {
  NUMBER: draftOrders.number, CREATED_AT: draftOrders.createdAt, UPDATED_AT: draftOrders.updatedAt,
  STATUS: draftOrders.status, TOTAL_PRICE: draftOrders.totalMinor, CUSTOMER_NAME: customerName,
};

export const draftOrderQueryResolvers = {
  draftOrder: (_parent: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => parseTypedGid(id, "DraftOrder") ? resolveDraftOrderNode(ctx, id) : null,
  draftOrders: (_parent: unknown, args: SearchPageArgs & CountArgs, ctx: AdminGraphqlCtx) => {
    const column = sortColumns[args.sortKey ?? ""];
    if (args.sortKey && args.sortKey !== "ID" && (!column || (args.sortKey === "CUSTOMER_NAME" && !ctx.canReadPii))) {
      unsupported(`Unavailable draft order sort key: ${args.sortKey}.`);
    }
    const sort: PageSort = { columns: column ? [column, draftOrders.legacyId] : [draftOrders.legacyId] };
    return paginateInSql(ctx.db, draftOrders, "DraftOrder", eq(draftOrders.orgId, ctx.orgId), draftFilter(ctx, args), sort, args, row => draftNode(ctx, row));
  },
  draftOrdersCount: async (_parent: unknown, args: CountArgs, ctx: AdminGraphqlCtx) => {
    const { limit = 10_000 } = args;
    if (limit != null && limit < 0) unsupported("Count limit must be non-negative.");
    const rows = ctx.db.select({ id: draftOrders.id }).from(draftOrders).where(draftFilter(ctx, args));
    if (limit != null) rows.limit(limit + 1);
    const [result] = await ctx.db.select({ n: count() }).from(rows.as("matching"));
    return countResult(result.n, args);
  },
};

type Price = { amount: string | number; currencyCode: string };
type LineInput = {
  quantity: number; variantId?: string | null; customAttributes?: { key: string; value: string }[] | null;
  originalUnitPriceWithCurrency?: Price | null; title?: string | null; sku?: string | null;
  requiresShipping?: boolean | null; priceOverride?: Price | null;
};
type DraftInput = {
  lineItems?: LineInput[] | null; presentmentCurrencyCode?: string | null;
  purchasingEntity?: { customerId?: string | null } | null;
  appliedDiscount?: { value: number; valueType: string; amountWithCurrency?: Price | null } | null;
  shippingLine?: { title?: string | null; priceWithCurrency?: Price | null } | null;
  email?: string | null; note?: string | null; tags?: string[] | null; taxExempt?: boolean | null;
  shippingAddress?: Params | null; billingAddress?: Params | null;
};

function invalid(field: string, message: string): never {
  throw new UserError(400, message, { field: `input.${field}` });
}

function priceMinor(price: Price | null | undefined, currency: string, field: string) {
  if (!price || price.currencyCode !== currency) invalid(field, `Provide an amount in ${currency}.`);
  try {
    // The native input requires a safe integer. Convert only after checking currency precision.
    const value = minorAsNumber(toMinor(String(price.amount), currency));
    if (!Number.isSafeInteger(value) || value < 0) invalid(field, `Invalid amount in ${currency}.`);
    return value;
  } catch (error) {
    if (error instanceof CurrencyError) invalid(field, `Invalid amount or precision in ${currency}.`);
    throw error;
  }
}

async function lineBody(ctx: AdminGraphqlCtx, line: LineInput, index: number, currency: string) {
  const field = `lineItems[${index}]`;
  const base = { quantity: line.quantity, ...(line.customAttributes != null ? { attributes: line.customAttributes } : {}) };
  if (line.variantId != null) {
    assertKnownKeys(line, ["variantId", "quantity", "customAttributes", "priceOverride"], `input.${field}`);
    const variant = await findVariantByGid(ctx, line.variantId);
    if (!variant) invalid(`${field}.variantId`, "Product variant not found.");
    return {
      ...base, variantId: variant.id,
      ...(line.priceOverride ? { priceMinor: priceMinor(line.priceOverride, currency, `${field}.priceOverride`) } : {}),
    };
  }
  if (line.priceOverride != null) invalid(`${field}.priceOverride`, "Price overrides require a variant.");
  return {
    ...base, title: line.title,
    priceMinor: priceMinor(line.originalUnitPriceWithCurrency, currency, `${field}.originalUnitPriceWithCurrency`),
    ...(line.sku != null ? { sku: line.sku } : {}),
    ...(line.requiresShipping != null ? { requiresShipping: line.requiresShipping } : {}),
  };
}

function requirePersonalAccess(ctx: AdminGraphqlCtx, input: DraftInput) {
  if (ctx.canReadPii) return;
  const field = (["email", "purchasingEntity", "shippingAddress", "billingAddress", "note"] as const)
    .find(name => input[name] !== undefined);
  if (field || input.lineItems?.some(line => line.customAttributes !== undefined)) {
    throw new UserError(403, "Customer data access is required.", { field: ["input", field ?? "lineItems"] });
  }
}

async function draftBody(ctx: AdminGraphqlCtx, input: DraftInput, current: DraftRow | null) {
  const { lineItems, presentmentCurrencyCode, purchasingEntity, shippingLine, appliedDiscount, ...rest } = input;
  const currency = (current?.currency ?? (await loadShopRow(ctx))?.currency)?.trim();
  if (!currency) throw new UserError(404, "Shop not found.");
  if (presentmentCurrencyCode != null && presentmentCurrencyCode !== currency) {
    invalid("presentmentCurrencyCode", `This shop supports drafts in ${currency}.`);
  }
  const body: Params = { ...rest };
  if (lineItems !== undefined) {
    if (!lineItems?.length || lineItems.length > 100) invalid("lineItems", "Provide between 1 and 100 line items.");
    const lines = [];
    for (const [index, line] of lineItems.entries()) lines.push(await lineBody(ctx, line, index, currency));
    body.lines = lines;
  }
  if (purchasingEntity !== undefined) {
    if (purchasingEntity === null) body.customerId = null;
    else {
      const customer = purchasingEntity.customerId && await findCustomerByGid(ctx, purchasingEntity.customerId);
      if (!customer || customer.redactedAt) invalid("purchasingEntity.customerId", "Customer not found.");
      body.customerId = customer.id;
    }
  }
  if (shippingLine !== undefined) {
    body.shipping = shippingLine === null ? null : {
      title: shippingLine.title,
      priceMinor: priceMinor(shippingLine.priceWithCurrency, currency, "shippingLine.priceWithCurrency"),
    };
  }
  if (appliedDiscount !== undefined) {
    if (appliedDiscount === null) body.discountMinor = 0;
    else {
      if (appliedDiscount.valueType !== "FIXED_AMOUNT") invalid("appliedDiscount.valueType", "Only fixed amount discounts are supported.");
      const value = priceMinor({ amount: appliedDiscount.value, currencyCode: currency }, currency, "appliedDiscount.value");
      const amount = appliedDiscount.amountWithCurrency;
      if (amount && priceMinor(amount, currency, "appliedDiscount.amountWithCurrency") !== value) {
        invalid("appliedDiscount.amountWithCurrency", "Amount must match the fixed discount value.");
      }
      body.discountMinor = value;
    }
  }
  draftInput(body, !current);
  return body;
}

type Action = "cm.draft_order.create" | "cm.draft_order.update" | "cm.draft_order.delete";
type MutationArgs = { id?: string; input: DraftInput | { id: string } };

async function prepare(ctx: AdminGraphqlCtx, action: Action, args: MutationArgs): Promise<Params> {
  const id = "id" in args.input ? args.input.id : args.id;
  const current = id !== undefined ? await findDraft(ctx, id) : null;
  if (action !== "cm.draft_order.create" && !current) {
    throw new UserError(404, "Draft order not found.", { field: args.id === undefined ? "input.id" : "id" });
  }
  const target = current ? { id: current.id, expectedVersion: current.version } : {};
  if ("id" in args.input) return { ...target, deletedId: gid("DraftOrder", current!.legacyId) };
  return { ...target, body: await draftBody(ctx, args.input, current) };
}

function mutation(action: Action) {
  const deleting = action === "cm.draft_order.delete";
  const resultKey = deleting ? "deletedId" : "draftOrder";
  return async (_parent: unknown, args: MutationArgs, ctx: AdminGraphqlCtx) => {
    const field = deleting ? ["input", "id"] : ["input"];
    try {
      if (!("id" in args.input)) requirePersonalAccess(ctx, args.input);
      // Reuse the exact target and version on retry, including after a successful deletion.
      const graphqlDigest = paramsDigest(args);
      const prior = await findPriorGovRequest(ctx, action);
      const params: Params = prior?.graphqlDigest === graphqlDigest ? prior : { graphqlDigest, ...await prepare(ctx, action, args) };
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return { [resultKey]: null, userErrors: ran.userErrors };
      if (deleting) return { deletedId: params.deletedId, userErrors: [] };
      const saved = shownBody(ran.result) as { draftOrder: { id: string } };
      const draftOrder = await resolveDraftOrderNode(ctx, gid("DraftOrder", saved.draftOrder.id));
      return { draftOrder, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field);
      if (!userErrors) throw error;
      return { [resultKey]: null, userErrors };
    }
  };
}

export const draftOrderMutationResolvers = {
  draftOrderCreate: mutation("cm.draft_order.create"),
  draftOrderUpdate: mutation("cm.draft_order.update"),
  draftOrderDelete: mutation("cm.draft_order.delete"),
};
