import { isDeepStrictEqual } from "node:util";
import { and, count, eq, inArray, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { draftBatchInput } from "../admin/bulk.ts";
import { assertKnownKeys, userError, UserError } from "../admin/input.ts";
import { customers, draftOrders, orderLines, orders, variants } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { personalFilter } from "../governance/pii.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { escapeHtml } from "../http/html.ts";
import { CurrencyError } from "../money/currencies.ts";
import { draftGrossAmounts } from "../money/draft.ts";
import { minorAsNumber, multiplyMinor, subtractMinor, toMinor } from "../money/money.ts";
import { renderDraftInvoiceNotification } from "../notifications/deliver-hook.ts";
import { calculateDraft, draftInput, draftViewWithTax } from "../orders/drafts.ts";
import type { DraftRow } from "../orders/drafts.ts";
import { bulkJob, selectionQuery, type Selection } from "./bulk-selection.ts";
import { countResult } from "./connections.ts";
import type { CountArgs, SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { draftRates } from "./draft-orders-delivery.ts";
import { derivedLegacyId, moneyBag, parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { encodeAdminCursor, paginate, paginateInSql } from "./paging.ts";
import type { PageArgs, PageSort } from "./paging.ts";
import { findCustomerByGid, findOrderByGid, loadShopRow, mailingAddressNode, resolveNodeById } from "./queries.ts";
import { dateMatches, idMatches, searchInSql, tagMatches, textMatches } from "./sql-search.ts";

async function findDraft(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "DraftOrder");
  if (!id) return null;
  const target = id.kind === "legacy" ? eq(draftOrders.legacyId, id.legacyId) : eq(draftOrders.id, id.id);
  const [row] = await ctx.db.select().from(draftOrders).where(and(eq(draftOrders.orgId, ctx.orgId), target));
  return row ?? null;
}

type Quote = Awaited<ReturnType<typeof calculateDraft>>;

function draftAmounts(ctx: AdminGraphqlCtx, draft: Omit<Quote, "taxPending">) {
  const currency = draft.currency.trim();
  const bag = (amount: bigint) => moneyBag(amount, currency);
  const { subtotalMinor, shippingMinor } = draftGrossAmounts(draft);
  const discount = bag(draft.discountMinor);
  return {
    billingAddressMatchesShippingAddress: ctx.canReadPii && !!draft.billingAddress && isDeepStrictEqual(draft.billingAddress, draft.shippingAddress),
    customer: () => ctx.canReadPii && draft.customerId ? resolveNodeById(ctx, gid("Customer", draft.customerId)) : null,
    currencyCode: currency,
    presentmentCurrencyCode: currency,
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
  };
}

function draftNode(ctx: AdminGraphqlCtx, draft: DraftRow) {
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
    order: () => draft.completedOrderId ? resolveNodeById(ctx, gid("Order", draft.completedOrderId)) : null,
    ...draftAmounts(ctx, draft),
    taxExempt: draft.taxExempt,
    email: ctx.canReadPii ? draft.email : null,
    note2: ctx.canReadPii ? draft.note : null,
    shippingAddress: () => ctx.canReadPii ? mailingAddressNode(draft.shippingAddress, derivedLegacyId(`draft-ship:${draft.id}`)) : null,
    billingAddress: () => ctx.canReadPii ? mailingAddressNode(draft.billingAddress, derivedLegacyId(`draft-bill:${draft.id}`)) : null,
    shippingLine: draft.shippingTitle ? { id: gid("ShippingLine", derivedLegacyId(`draft-shipping:${draft.id}`)), title: draft.shippingTitle } : null,
    tags: draft.tags,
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
  return {
    __typename: "DraftOrderLineItem",
    id: `${gid("DraftOrderLineItem", key)}?draft_order_id=${draft.legacyId}`,
    ...lineFields(ctx, draft.currency.trim(), line),
  };
}

function lineFields(ctx: AdminGraphqlCtx, currency: string, line: DraftRow["lines"][number]) {
  const bag = (amount: bigint) => moneyBag(amount, currency);
  const ref = (type: string, id: string | null) => id ? resolveNodeById(ctx, gid(type, id)) : null;
  const unit = bag(BigInt(line.unitPriceMinor));
  const original = multiplyMinor(BigInt(line.unitPriceMinor), BigInt(line.quantity));
  const lineDiscount = BigInt(line.discountMinor);
  return {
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
  draftOrderAvailableDeliveryOptions: deliveryOptions,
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

async function draftLinesBody(ctx: AdminGraphqlCtx, lines: LineInput[], currency: string) {
  const ids: string[] = [];
  const legacy: bigint[] = [];
  const keys = lines.map((line, index) => {
    if (line.variantId == null) return null;
    const parsed = parseTypedGid(line.variantId, "ProductVariant");
    if (!parsed) invalid(`lineItems[${index}].variantId`, "Product variant not found.");
    if (parsed.kind === "uuid") {
      ids.push(parsed.id);
      return parsed.id;
    }
    legacy.push(parsed.legacyId);
    return String(parsed.legacyId);
  });
  const rows = ids.length || legacy.length ? await ctx.db.select({ id: variants.id, legacy: variants.legacyId }).from(variants)
    .where(and(eq(variants.orgId, ctx.orgId), or(inArray(variants.id, ids), inArray(variants.legacyId, legacy)))) : [];
  const byKey = new Map<string, string>();
  for (const row of rows) {
    byKey.set(row.id, row.id);
    byKey.set(String(row.legacy), row.id);
  }
  return lines.map((line, index) => lineBody(line, index, currency, byKey.get(keys[index] ?? "")));
}

function lineBody(line: LineInput, index: number, currency: string, variantId: string | undefined) {
  const field = `lineItems[${index}]`;
  const base = { quantity: line.quantity, ...(line.customAttributes != null ? { attributes: line.customAttributes } : {}) };
  if (line.variantId != null) {
    assertKnownKeys(line, ["variantId", "quantity", "customAttributes", "priceOverride"], `input.${field}`);
    if (!variantId) invalid(`${field}.variantId`, "Product variant not found.");
    return {
      ...base, variantId,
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
    body.lines = await draftLinesBody(ctx, lineItems, currency);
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
  return body;
}

type Action = "cm.draft_order.create" | "cm.draft_order.update" | "cm.draft_order.delete";
type MutationArgs = { id?: string; input: DraftInput | { id: string } } | { id?: string | null } | { orderId: string };

async function prepare(ctx: AdminGraphqlCtx, action: Action, args: MutationArgs): Promise<Params> {
  if ("orderId" in args) return paramsFromOrder(ctx, args.orderId);
  if (!("input" in args)) return duplicateParams(ctx, args.id);
  const id = "id" in args.input ? args.input.id : args.id;
  const current = id !== undefined ? await findDraft(ctx, id) : null;
  if (action !== "cm.draft_order.create" && !current) {
    throw new UserError(404, "Draft order not found.", { field: args.id === undefined ? "input.id" : "id" });
  }
  const target = current ? { id: current.id, expectedVersion: current.version } : {};
  if ("id" in args.input) return { ...target, deletedId: gid("DraftOrder", current!.legacyId) };
  const body = await draftBody(ctx, args.input, current);
  draftInput(body, !current);
  return { ...target, body };
}

function mutation(action: Action) {
  const deleting = action === "cm.draft_order.delete";
  const resultKey = deleting ? "deletedId" : "draftOrder";
  return async (_parent: unknown, args: MutationArgs, ctx: AdminGraphqlCtx) => {
    const field = deleting ? ["input", "id"] : "input" in args ? ["input"] : ["orderId" in args ? "orderId" : "id"];
    try {
      if (!("input" in args)) requireDraftAccess(ctx);
      else if (!("id" in args.input)) requirePersonalAccess(ctx, args.input);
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

function draftBatch(operation: "addTags" | "removeTags" | "delete") {
  return (_parent: unknown, args: Selection, ctx: AdminGraphqlCtx) =>
    bulkJob(ctx, "cm.draft_order.bulk", args, { operation }, async () => {
      const query = await selectionQuery(ctx, "DRAFT_ORDER", args, ["tag", "status", "id", "name"]);
      const keys = args.ids?.map(id => parseTypedGid(id, "DraftOrder"));
      const d = draftOrders;
      const where = keys ? or(
        inArray(d.id, keys.flatMap(k => k?.kind === "uuid" ? [k.id] : [])),
        inArray(d.legacyId, keys.flatMap(k => k?.kind === "legacy" ? [k.legacyId] : [])),
      ) : draftFilter(ctx, { query });
      const rows = await ctx.db.select({ id: d.id, legacyId: d.legacyId, status: d.status, expectedVersion: d.version })
        .from(d).where(and(eq(d.orgId, ctx.orgId), where)).orderBy(d.id).limit(251);
      const found = new Set(rows.flatMap(row => [row.id, String(row.legacyId)]));
      keys?.forEach((key, index) => {
        if (!key || !found.has(key.kind === "uuid" ? key.id : String(key.legacyId))) {
          throw userError(404, ["ids", index], "Draft order not found.", "INVALID");
        }
      });
      if (!rows.length || rows.length > 250) throw userError(400, ["search"], "Select 1 to 250 draft orders.", "INVALID");
      if (rows.some(row => row.status === "completed")) {
        throw userError(409, [keys ? "ids" : "search"], "Completed draft orders cannot be changed.", "INVALID");
      }
      const targets = rows.map(({ id, expectedVersion }) => ({ id, expectedVersion }));
      const body = { operation, targets, ...(args.tags ? { tags: args.tags } : {}) };
      draftBatchInput(body);
      return { body };
    });
}

export const draftOrderMutationResolvers = {
  draftOrderBulkAddTags: draftBatch("addTags"),
  draftOrderBulkRemoveTags: draftBatch("removeTags"),
  draftOrderBulkDelete: draftBatch("delete"),
  draftOrderCalculate: calculate,
  draftOrderComplete: complete,
  draftOrderCreateFromOrder: mutation("cm.draft_order.create"),
  draftOrderDuplicate: mutation("cm.draft_order.create"),
  draftOrderInvoicePreview: invoicePreview,
  draftOrderCreate: mutation("cm.draft_order.create"),
  draftOrderUpdate: mutation("cm.draft_order.update"),
  draftOrderDelete: mutation("cm.draft_order.delete"),
};

async function complete(_parent: unknown, { id, paymentPending }: { id: string; paymentPending?: boolean | null }, ctx: AdminGraphqlCtx) {
  const field = ["id"];
  try {
    const pending = paymentPending ?? false;
    const graphqlDigest = paramsDigest({ id, paymentPending: pending });
    const prior = await findPriorGovRequest(ctx, "cm.draft_order.complete");
    let params: Params;
    if (prior?.graphqlDigest === graphqlDigest) {
      params = prior;
    } else {
      const draft = await findDraft(ctx, id);
      if (!draft) throw new UserError(404, "Draft order not found.", { field: "id" });
      params = {
        graphqlDigest,
        id: draft.id,
        expectedVersion: draft.version,
        totalMinor: minorAsNumber(draft.totalMinor),
        currency: draft.currency,
        paymentPending: pending,
      };
    }
    const ran = await runGoverned(ctx, "cm.draft_order.complete", params, { field });
    if (!ran.ok) return { draftOrder: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const saved = shownBody(ran.result) as { draftOrder: { id: string } };
    const draftOrder = await resolveDraftOrderNode(ctx, gid("DraftOrder", saved.draftOrder.id));
    return { draftOrder, userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field);
    if (!userErrors) throw error;
    return { draftOrder: null, userErrors };
  }
}

function requireDraftAccess(ctx: AdminGraphqlCtx) {
  if (!ctx.canReadPii) throw new UserError(403, "Customer data access is required.", { field: "id" });
}

async function sourceDraft(ctx: AdminGraphqlCtx, id?: string | null) {
  const draft = id && await findDraft(ctx, id);
  if (!draft) throw new UserError(404, "Draft order not found.", { field: "id" });
  return draft;
}

async function paramsFromOrder(ctx: AdminGraphqlCtx, orderId: string) {
  const field = "orderId";
  const order = await findOrderByGid(ctx, orderId);
  if (!order) throw new UserError(404, "Order not found.", { field });
  if (order.source || order.editedAt || order.taxesIncluded || order.currency !== (await loadShopRow(ctx))?.currency ||
      order.dutyMinor || order.importTaxMinor || order.customsFeeMinor || order.tipMinor) {
    throw new UserError(400, "This order cannot be represented by a shop-currency draft.", { field });
  }
  const lines = await ctx.db.select().from(orderLines).where(and(eq(orderLines.orgId, ctx.orgId), eq(orderLines.orderId, order.id)))
    .orderBy(orderLines.id).limit(101);
  if (!lines.length || lines.length > 100 || lines.some(line => line.sellingPlanId || line.isGiftCard || line.components.length ||
      line.editedQuantity != null || line.addedByEditId || line.addedByReturnId || (!line.variantId && line.productId))) {
    throw new UserError(400, "Only 1 to 100 ordinary variant or custom lines can be copied.", { field });
  }
  // Snapshot the merchandise and quoted prices. Tax is recalculated when the new draft is created.
  const shippingTitle = (order.shippingMethod as { title?: string } | null)?.title;
  const body = {
    email: order.email, customerId: order.customerId, tags: order.tags, note: order.note,
    shippingAddress: order.shippingAddress, billingAddress: order.billingAddress,
    shipping: shippingTitle || order.shippingMinor ? { title: shippingTitle ?? "Shipping", priceMinor: minorAsNumber(order.shippingMinor) } : null,
    discountMinor: minorAsNumber(order.discountMinor),
    lines: lines.map(line => ({
      ...(line.variantId ? { variantId: line.variantId } : { title: line.productTitle, sku: line.sku, requiresShipping: line.requiresShipping }),
      quantity: line.quantity, attributes: line.attributes, priceMinor: minorAsNumber(line.unitPriceMinor),
    })),
  };
  draftInput(body, true);
  const [current] = await ctx.db.select({ version: orders.version }).from(orders)
    .where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, order.id)));
  if (current?.version !== order.version) throw new UserError(409, "Order changed while copying. Retry the request.", { field });
  return { body, sourceOrderId: order.id, sourceVersion: order.version };
}

async function duplicateParams(ctx: AdminGraphqlCtx, id?: string | null) {
  const draft = await sourceDraft(ctx, id);
  if (draft.currency !== (await loadShopRow(ctx))?.currency) {
    throw new UserError(400, "Draft currency must match the shop currency.", { field: "id" });
  }
  const { shippingMinor } = draftGrossAmounts(draft);
  const body = {
    email: draft.email, customerId: draft.customerId, tags: draft.tags, note: draft.note, taxExempt: draft.taxExempt,
    shippingAddress: draft.shippingAddress, billingAddress: draft.billingAddress,
    shipping: draft.shippingTitle ? { title: draft.shippingTitle, priceMinor: minorAsNumber(shippingMinor) } : null,
    discountMinor: minorAsNumber(draft.discountMinor),
    lines: draft.lines.map(line => ({
      ...(line.variantId ? { variantId: line.variantId } : { title: line.title, sku: line.sku, requiresShipping: line.requiresShipping }),
      quantity: line.quantity, attributes: line.attributes ?? [], priceMinor: minorAsNumber(line.unitPriceMinor),
    })),
    ...(!draft.taxCalculationId && draft.taxMinor ? { taxMinor: minorAsNumber(draft.taxMinor) } : {}),
  };
  draftInput(body, true);
  return { body, sourceDraftId: draft.id, sourceVersion: draft.version };
}

async function quoteInput(ctx: AdminGraphqlCtx, input: DraftInput) {
  requirePersonalAccess(ctx, input);
  const body = await draftBody(ctx, input, null);
  return calculateDraft(ctx.db, ctx.orgId, draftInput(body, true));
}

async function calculate(_parent: unknown, { input }: { input: DraftInput }, ctx: AdminGraphqlCtx) {
  try {
    const quote = await quoteInput(ctx, input);
    if (quote.taxPending) {
      throw new UserError(409, "Tax is pending. Save the draft to request a provider calculation.", { field: "input" });
    }
    const items = input.lineItems ?? [];
    const variants = items.filter(line => line.variantId);
    const amounts = draftAmounts(ctx, quote);
    const calculatedDraftOrder = {
      ...amounts,
      amountDueNowSet: amounts.totalPriceSet, amountDueLaterSet: moneyBag(0, quote.currency),
      anyVariantPricesOverridden: variants.some(line => !!line.priceOverride),
      allVariantPricesOverridden: variants.length > 0 && variants.every(line => !!line.priceOverride),
      shippingLine: quote.shippingTitle ? { title: quote.shippingTitle } : null,
      availableShippingRates: async () => (await draftRates(ctx, quote)).filter(rate => rate.kind === "shipping"),
      warnings: [],
      lineItems: () => quote.lines.map((line, i) => {
        const fields = lineFields(ctx, quote.currency, line);
        return {
          ...fields,
          priceOverride: items[i].priceOverride ? fields.originalUnitPriceSet.presentmentMoney : null,
          originalUnitPrice: fields.originalUnitPriceSet.presentmentMoney, originalTotal: fields.originalTotalSet.presentmentMoney,
          discountedTotal: fields.discountedTotalSet.presentmentMoney, totalDiscount: fields.totalDiscountSet.presentmentMoney,
        };
      }),
    };
    return { calculatedDraftOrder, userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, ["input"]);
    if (!userErrors) throw error;
    return { calculatedDraftOrder: null, userErrors };
  }
}

type DeliveryArgs = {
  input: DraftInput & { marketRegionCountryCode?: string | null };
  search?: string | null; localPickupFrom?: number | null; localPickupCount?: number | null; sessionToken?: string | null;
};

async function deliveryOptions(_parent: unknown, args: DeliveryArgs, ctx: AdminGraphqlCtx) {
  const from = args.localPickupFrom ?? 0;
  const count = args.localPickupCount ?? 100;
  if (from < 0 || count < 0 || count > 100) unsupported("Provide a non-negative pickup offset and a count from 0 to 100.");
  if (args.sessionToken != null) unsupported("Delivery session tokens are unavailable.");
  const { marketRegionCountryCode, ...input } = args.input;
  try {
    const quote = await quoteInput(ctx, input);
    if (marketRegionCountryCode && quote.shippingAddress?.countryCode && quote.shippingAddress.countryCode !== marketRegionCountryCode) {
      unsupported("A different market country and shipping country require cross-market rates.");
    }
    const search = args.search?.trim().toLowerCase();
    const options = (await draftRates(ctx, quote, marketRegionCountryCode))
      .filter(rate => !search || rate.title.toLowerCase().includes(search));
    const pickup = options.filter(rate => rate.kind === "pickup");
    const page = pickup.slice(from, from + count);
    return {
      availableShippingRates: options.filter(rate => rate.kind === "shipping"),
      availableLocalDeliveryRates: options.filter(rate => rate.kind === "local_delivery"),
      availableLocalPickupOptions: page,
      pageInfo: {
        hasPreviousPage: from > 0 && pickup.length > 0, hasNextPage: from + count < pickup.length,
        startCursor: page[0]?.handle ?? null, endCursor: page.at(-1)?.handle ?? null,
      },
    };
  } catch (error) {
    const errors = mapWriteError(error, ["input"]);
    if (!errors?.length) throw error;
    unsupported(errors[0].message);
  }
}

type PreviewArgs = { id: string; email?: { subject?: string | null; customMessage?: string | null } | null };

async function invoicePreview(_parent: unknown, { id, email }: PreviewArgs, ctx: AdminGraphqlCtx) {
  try {
    requireDraftAccess(ctx);
    const draft = await sourceDraft(ctx, id);
    if (draft.status !== "open") throw new UserError(400, "Preview an open draft order.", { field: "id" });
    if ((await draftViewWithTax(ctx.db, draft)).tax.status === "pending") {
      throw new UserError(409, "Tax is pending. Save the draft before previewing the invoice.", { field: "id" });
    }
    for (const [key, value] of Object.entries(email ?? {})) {
      if (value != null && key !== "subject" && key !== "customMessage") {
        throw new UserError(400, "Invoice previews support only subject and customMessage.", { field: `email.${key}` });
      }
    }
    if (email?.subject != null && (!email.subject.trim() || /[\r\n]/.test(email.subject) || email.subject.length > 255)) {
      throw new UserError(400, "Use a single subject line up to 255 characters.", { field: "email.subject" });
    }
    if ((email?.customMessage?.length ?? 0) > 5000) {
      throw new UserError(400, "Use a message up to 5000 characters.", { field: "email.customMessage" });
    }
    const shop = await loadShopRow(ctx);
    if (!shop) throw new UserError(404, "Shop not found.");
    const rendered = await renderDraftInvoiceNotification(ctx.db, ctx.orgId, {
      shopName: shop.name, number: draft.number, displayName: `#D${draft.number}`, currency: draft.currency,
      totalMinor: draft.totalMinor, invoiceUrl: "",
    });
    if (rendered.disabled) throw new UserError(400, "Draft invoice notifications are disabled.");
    const message = email?.customMessage ? `<p>${escapeHtml(email.customMessage).replace(/\r?\n/g, "<br>")}</p>` : "";
    const previewHtml = /<body\b[^>]*>/i.test(rendered.html)
      ? rendered.html.replace(/<body\b[^>]*>/i, tag => tag + message) : message + rendered.html;
    return { previewSubject: escapeHtml(email?.subject ?? rendered.subject), previewHtml, userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, ["id"]);
    if (!userErrors) throw error;
    return { previewHtml: null, previewSubject: null, userErrors };
  }
}
