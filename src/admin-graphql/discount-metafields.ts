import { and, eq, inArray, or } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { storedCodeAs } from "../cart/store.ts";
import { collections, discountCodes, discountRedeemCodes, products } from "../db/schema.ts";
import { assertKnownKeys, fieldPath, UserError, WriteError } from "../admin/input.ts";
import type { Fields } from "../admin/input.ts";
import { discountInput } from "../admin/pricing-input.ts";
import { getDiscount } from "../admin/pricing.ts";
import { normalizeValue } from "../content/values.ts";
import { governedMetafieldParams } from "../content/data.ts";
import { withOrderMetafieldValues } from "../content/order-metafield-values.ts";
import type { setMetafields } from "../content/data.ts";
import { money } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { simpleMetafieldOwner } from "./metafield-definitions.ts";
import { metafieldNode } from "./catalog-metafield-query.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseAdminGid, parseMoneyToMinor, parseTypedGid } from "./gids.ts";
import type { GenericUserError } from "./mutations.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { discountCodesConnection, discountCodeTotals } from "./redeem-codes.ts";
import { checkInputSize, paginateInSql, type PageArgs } from "./paging.ts";
import { collectionNode, productNode, findCollectionByGid, findOrderByGid, findProductByGid, findVariantByGid, loadShopRow } from "./queries.ts";

export type DiscountView = Awaited<ReturnType<typeof getDiscount>>;

// Older receipts predate discount timestamps. Preserve their snapshot even when the discount has since been edited or deleted.
export function discountReceipt(done: { result: { body: unknown }; request: { firstRunAt: Date | null; createdAt: Date } }): DiscountView {
  const receipt = done.result.body as DiscountView;
  if (receipt.createdAt && receipt.updatedAt) return receipt;
  const at = (done.request.firstRunAt ?? done.request.createdAt).toISOString();
  return { ...receipt, createdAt: receipt.createdAt ?? at, updatedAt: receipt.updatedAt ?? at };
}
export type DiscountInput = {
  tags?: string[] | null;
  title?: string | null;
  code?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
  appliesOncePerCustomer?: boolean | null;
  usageLimit?: number | null;
  recurringCycleLimit?: number | null;
  context?: ({ all?: "ALL" | null } & Fields) | null;
  combinesWith?: ({
    productDiscounts?: boolean | null;
    orderDiscounts?: boolean | null;
    shippingDiscounts?: boolean | null;
  } & Fields) | null;
  customerGets?: ({
    value?: ({
      percentage?: number | null;
      discountAmount?: ({ amount?: unknown; appliesOnEachItem?: boolean | null } & Fields) | null;
    } & Fields) | null;
    items?: ({
      all?: boolean | null;
      products?: ({ productsToAdd?: string[] | null; productsToRemove?: string[] | null } & Fields) | null;
      collections?: ({ add?: string[] | null; remove?: string[] | null } & Fields) | null;
    } & Fields) | null;
  } & Fields) | null;
  minimumRequirement?: {
    quantity?: { greaterThanOrEqualToQuantity?: unknown } | null;
    subtotal?: { greaterThanOrEqualToSubtotal?: unknown } | null;
  } | null;
} & Fields;

type MetafieldInput = {
  ownerId: string;
  namespace?: string | null;
  key: string;
  value: string;
  type?: string | null;
  compareDigest?: string | null;
};

const codePath = ["basicCodeDiscount"];
export const automaticPath = ["automaticBasicDiscount"];
const metafieldsPath = ["metafields"];
export const DISCOUNT_CODES = new Set(["BLANK", "INVALID", "CONFLICT", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const METAFIELD_CODES = new Set([
  "CAPABILITY_VIOLATION", "STALE_OBJECT", "INVALID_COMPARE_DIGEST", "INVALID_TYPE", "INVALID_VALUE",
  "APP_NOT_AUTHORIZED", "INCLUSION", "TAKEN", "PRESENT", "BLANK", "TOO_LONG", "TOO_SHORT",
  "LESS_THAN_OR_EQUAL_TO", "INVALID", "INTERNAL_ERROR", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

function unsupportedFields(input: Fields | null | undefined, fields: readonly string[], path: string[]) {
  if (input != null) assertKnownKeys(input, fields, path.join("."));
}

async function discountTargets(ctx: AdminGraphqlCtx, gids: string[] | null | undefined, type: "Product" | "Collection", path: string[]) {
  if (!gids?.length) return [];
  checkInputSize(path.join("."), gids.length);
  const table = type === "Product" ? products : collections;
  const parsed = gids.map((gid) => parseTypedGid(gid, type));
  // Resolve the entire delta in one shop-scoped read, retaining the original input indexes for errors.
  const rows = await ctx.db.select({ id: table.id, legacyId: table.legacyId }).from(table)
    .where(and(eq(table.orgId, ctx.orgId), or(
      inArray(table.id, parsed.flatMap((item) => item?.kind === "uuid" ? [item.id] : [])),
      inArray(table.legacyId, parsed.flatMap((item) => item?.kind === "legacy" ? [item.legacyId] : [])),
    )));
  const byId = new Map(rows.map((row) => [row.id, row.id]));
  const byLegacy = new Map(rows.map((row) => [row.legacyId, row.id]));
  return parsed.map((item, index) => {
    const id = item?.kind === "uuid" ? byId.get(item.id) : item && byLegacy.get(item.legacyId);
    if (!id) throw new UserError(404, "Discount target not found", { field: [...path, String(index)] });
    return id;
  });
}

export type Targets = Pick<DiscountView, "appliesTo" | "productIds" | "collectionIds">;
export type ItemInput = NonNullable<DiscountInput["customerGets"]>["items"];

type TargetPatch = Pick<Targets, "appliesTo"> & Partial<Pick<Targets, "productIds" | "collectionIds">>;

export async function discountItems(ctx: AdminGraphqlCtx, items: NonNullable<ItemInput>, path: string[], current?: Targets): Promise<TargetPatch> {
  unsupportedFields(items.products, current ? ["productsToAdd", "productsToRemove"] : ["productsToAdd"], [...path, "products"]);
  unsupportedFields(items.collections, current ? ["add", "remove"] : ["add"], [...path, "collections"]);
  if ([items.all === true, items.products != null, items.collections != null].filter(Boolean).length !== 1) {
    throw new UserError(400, "Choose all items, products, or collections", { field: path });
  }
  if (items.all) return current ? { appliesTo: "all", productIds: [], collectionIds: [] } : { appliesTo: "all" };
  const target = items.products ? "products" : "collections";
  if (current && current.appliesTo !== "all" && current.appliesTo !== target) {
    throw new UserError(400, "Products and collections cannot be targeted together", { field: path });
  }
  // Shopify sends a delta. The native update replaces a set, so bind this calculation to the version we read.
  const ids = new Set(current?.appliesTo === target ? (items.products ? current.productIds : current.collectionIds) : []);
  const type = items.products ? "Product" : "Collection";
  const add = items.products ? items.products.productsToAdd : items.collections?.add;
  const remove = items.products ? items.products.productsToRemove : items.collections?.remove;
  const addPath = [...path, target, items.products ? "productsToAdd" : "add"];
  const removePath = [...path, target, items.products ? "productsToRemove" : "remove"];
  if (!add?.length && !remove?.length) throw new UserError(400, "Select at least one discount target", { field: addPath });
  const added = new Set(await discountTargets(ctx, add, type, addPath));
  for (const id of await discountTargets(ctx, remove, type, removePath)) {
    if (added.has(id) || !ids.delete(id)) throw new UserError(400, "Choose a current target to remove without adding it back", { field: removePath });
  }
  for (const id of added) ids.add(id);
  if (!ids.size) throw new UserError(400, "Keep at least one target or explicitly select all items", { field: path });
  return items.products ? { appliesTo: target, productIds: [...ids] } : { appliesTo: target, collectionIds: [...ids] };
}

const hasBothMinimums = (d: DiscountView) => d.minQuantity > 0 && d.minSubtotalMinor !== "0";
const BOTH_MINIMUMS = "This discount has both a minimum quantity and a minimum subtotal. Use the native discounts API to read or change them together.";

export function percentOff(value: number, field: string[]) {
  if (!/^(?:0(?:\.\d{1,4})?|1)$/.test(String(value)) || value === 0) {
    throw new UserError(400, "percentage must be above zero and at most one, with at most four decimal places", { field });
  }
  return (value * 100).toFixed(2);
}

export async function discountTerms(ctx: AdminGraphqlCtx, input: DiscountInput, method: DiscountView["method"], path: string[], current?: DiscountView) {
  const automatic = method === "automatic";
  const { combinesWith, context, minimumRequirement } = input;
  unsupportedFields(context, ["all"], [...path, "context"]);
  unsupportedFields(combinesWith, ["orderDiscounts", "productDiscounts", "shippingDiscounts"], [...path, "combinesWith"]);
  const body: Fields = {
    method: current ? undefined : method,
    code: input.code,
    title: input.title,
    tags: input.tags ?? undefined,
    startsAt: input.startsAt ?? undefined,
    endsAt: input.endsAt,
    usageLimit: input.usageLimit,
    recurringCycleLimit: input.recurringCycleLimit,
    oncePerCustomer: input.appliesOncePerCustomer ?? undefined,
    combinesWith: combinesWith ? {
      product: combinesWith.productDiscounts ?? undefined,
      order: combinesWith.orderDiscounts ?? undefined,
      shipping: combinesWith.shippingDiscounts ?? undefined,
    } : undefined,
  };
  if (automatic) {
    if ((!current || input.title !== undefined) && !input.title?.trim()) {
      throw new UserError(400, "title is required", { field: [...path, "title"], code: "BLANK" });
    }
    if (!current && !input.startsAt) throw new UserError(400, "startsAt is required", { field: [...path, "startsAt"], code: "BLANK" });
  }
  if (context && context.all !== "ALL") throw new UserError(400, "Select all customers", { field: [...path, "context"] });
  if (combinesWith && Object.values(combinesWith).includes(null)) {
    throw new UserError(400, "Use true or false for each discount class", { field: [...path, "combinesWith"] });
  }
  if (minimumRequirement && !minimumRequirement.quantity && !minimumRequirement.subtotal) {
    throw new UserError(400, "Specify a minimum quantity or subtotal", { field: [...path, "minimumRequirement"] });
  }
  if (current) {
    for (const key of ["code", "startsAt", "appliesOncePerCustomer", "context", "customerGets", "combinesWith"] as const) {
      if (input[key] === null) throw new UserError(400, `${key} cannot be null`, { field: [...path, key] });
    }
    if (input.code !== undefined && input.code?.trim().toUpperCase() !== current.code) {
      throw new UserError(400, "A code cannot be renamed", { field: [...path, "code"] });
    }
    if (context) body.customerIds = [];
    if (minimumRequirement !== undefined) {
      if (hasBothMinimums(current)) throw new UserError(400, BOTH_MINIMUMS, { field: [...path, "minimumRequirement"] });
      body.minQuantity = 0;
      body.minSubtotalMinor = "0";
    }
  } else if (!automatic && input.code == null) throw new UserError(400, "code is required", { field: [...path, "code"], code: "BLANK" });
  if (input.usageLimit === 0) throw new UserError(400, "usageLimit must be above zero", { field: [...path, "usageLimit"] });
  if (minimumRequirement?.quantity && minimumRequirement.subtotal) {
    throw new UserError(400, "Choose a minimum quantity or subtotal", { field: [...path, "minimumRequirement"] });
  }
  if (minimumRequirement?.quantity) {
    const qty = minimumRequirement.quantity.greaterThanOrEqualToQuantity;
    const field = [...path, "minimumRequirement", "quantity", "greaterThanOrEqualToQuantity"];
    if ((typeof qty !== "number" && typeof qty !== "string") || !/^\d+$/.test(String(qty))) {
      throw new UserError(400, "A minimum quantity is required", { field });
    }
    body.minQuantity = Number(qty);
  }
  if (minimumRequirement?.subtotal) {
    const currencyCode = (await loadShopRow(ctx))?.currency.trim() ?? "USD";
    const amount = parseMoneyToMinor(minimumRequirement.subtotal.greaterThanOrEqualToSubtotal, currencyCode);
    if (amount == null || amount < 0n) {
      throw new UserError(400, "A nonnegative minimum subtotal is required", { field: [...path, "minimumRequirement", "subtotal", "greaterThanOrEqualToSubtotal"] });
    }
    body.minSubtotalMinor = amount.toString();
    body.currency = currencyCode;
  }
  return body;
}

export async function discountBody(ctx: AdminGraphqlCtx, input: DiscountInput, current?: DiscountView, method: DiscountView["method"] = "code"): Promise<Fields> {
  const automatic = method === "automatic";
  const basicPath = automatic ? automaticPath : codePath;
  unsupportedFields(input, [
    "title", "code", "startsAt", "endsAt", "appliesOncePerCustomer", "usageLimit", "context", "combinesWith", "customerGets", "minimumRequirement",
    "recurringCycleLimit", "tags",
  ], basicPath);
  const body = await discountTerms(ctx, input, method, basicPath, current);
  const { customerGets } = input;
  if (automatic && !current && !customerGets?.items) throw new UserError(400, "Select the items to discount", { field: [...basicPath, "customerGets", "items"], code: "BLANK" });
  unsupportedFields(customerGets, ["value", "items"], [...basicPath, "customerGets"]);
  const value = customerGets?.value;
  const valuePath = [...basicPath, "customerGets", "value"];
  unsupportedFields(value, ["percentage", "discountAmount"], valuePath);
  if (current && customerGets && (customerGets.items === null || (!customerGets.items && value === undefined))) {
    throw new UserError(400, "Provide discount items or a value", { field: [...basicPath, "customerGets"] });
  }
  if (value?.percentage != null && value.discountAmount != null) {
    throw new UserError(400, "Choose a percentage or a fixed amount", { field: valuePath });
  }
  if (value?.percentage != null) {
    body.kind = "percentage";
    body.percentOff = percentOff(value.percentage, [...valuePath, "percentage"]);
  } else if (value?.discountAmount) {
    const path = [...valuePath, "discountAmount"];
    if (value.discountAmount.appliesOnEachItem === true) {
      throw new UserError(400, "Fixed amounts per item are unsupported", { field: [...path, "appliesOnEachItem"] });
    }
    const currencyCode = (await loadShopRow(ctx))?.currency.trim() ?? "USD";
    const amount = parseMoneyToMinor(value.discountAmount.amount, currencyCode);
    if (amount == null || amount <= 0n) throw new UserError(400, "amount must be above zero", { field: [...path, "amount"] });
    body.kind = "fixed_amount";
    body.currency = currencyCode;
    body.amountOffMinor = amount.toString();
  } else if (!current || value !== undefined) {
    throw new UserError(400, "A discount value is required", { field: valuePath, code: "BLANK" });
  }
  if (current && body.kind && current.kind !== body.kind) {
    throw new UserError(400, "A discount cannot change between percentage and fixed amount", { field: valuePath });
  }

  if (current?.currency && body.currency && current.currency.trim() !== body.currency) {
    throw new UserError(400, "Discount currency differs from the shop currency", { field: basicPath });
  }
  if (customerGets?.items) Object.assign(body, await discountItems(ctx, customerGets.items, [...basicPath, "customerGets", "items"], current));
  // Automatic discounts on a subset are product discounts. Keep existing code discount request bodies stable for replay.
  if (automatic && body.appliesTo) body.class = body.appliesTo === "all" ? "order" : "product";
  if (current && !Object.values(body).some((v) => v !== undefined)) throw new UserError(400, "Provide a discount change", { field: basicPath });
  discountInput(body);
  return body;
}

function targetItems(d: Targets & { id: string }, side = "") {
  if (d.appliesTo === "products") {
    return {
      __typename: "DiscountProducts",
      products: (args: PageArgs, ctx: AdminGraphqlCtx) => {
        const scope = and(eq(products.orgId, ctx.orgId), inArray(products.id, d.productIds))!;
        return paginateInSql(ctx.db, products, `DiscountProducts${side}:${d.id}`, scope, scope,
          { columns: [products.legacyId] }, args, (p) => productNode(ctx, p));
      },
    };
  }
  if (d.appliesTo === "collections") {
    return {
      __typename: "DiscountCollections",
      collections: (args: PageArgs, ctx: AdminGraphqlCtx) => {
        const scope = and(eq(collections.orgId, ctx.orgId), inArray(collections.id, d.collectionIds))!;
        return paginateInSql(ctx.db, collections, `DiscountCollections${side}:${d.id}`, scope, scope,
          { columns: [collections.legacyId] }, args, (c) => collectionNode(ctx, c));
      },
    };
  }
  return { __typename: "AllDiscountItems", allItems: true };
}

// Native “all” on the reward side means the same pool as the qualifying items.
export function getTargets(d: DiscountView): Targets {
  return d.getAppliesTo === "all"
    ? { appliesTo: d.appliesTo, productIds: d.productIds, collectionIds: d.collectionIds }
    : { appliesTo: d.getAppliesTo, productIds: d.getProductIds, collectionIds: d.getCollectionIds };
}

export function discountDetails(d: DiscountView) {
  const prefix = d.method === "automatic" ? "DiscountAutomatic" : "DiscountCode";
  const now = new Date().toISOString();
  // Cart pricing applies to both regular and selling-plan lines. Later contract renewals have their own cycle limit.
  const purchases = { appliesOnOneTimePurchase: true, appliesOnSubscription: true };
  const common = {
    minimumRequirement() {
      // This nullable Shopify union can represent one condition. Leave unrelated selections usable.
      if (hasBothMinimums(d)) throw new GraphQLError(BOTH_MINIMUMS, { extensions: { code: "UNSUPPORTED_DISCOUNT_MINIMUM_REQUIREMENT" } });
      if (d.minQuantity > 0) return { __typename: "DiscountMinimumQuantity", greaterThanOrEqualToQuantity: String(d.minQuantity) };
      if (d.minSubtotalMinor !== "0" && d.currency) {
        return { __typename: "DiscountMinimumSubtotal", greaterThanOrEqualToSubtotal: money(d.minSubtotalMinor, d.currency.trim()) };
      }
      return null;
    },
    discountClasses: [d.class.toUpperCase()],
    title: d.title ?? d.code,
    tags: d.tags,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    startsAt: d.startsAt,
    endsAt: d.endsAt,
    status: !d.active || (d.endsAt !== null && d.endsAt <= now) ? "EXPIRED" : d.startsAt! > now ? "SCHEDULED" : "ACTIVE",
    combinesWith: {
      productDiscounts: d.combinesWith.product,
      orderDiscounts: d.combinesWith.order,
      shippingDiscounts: d.combinesWith.shipping,
    },
  };
  if (d.kind === "free_shipping") {
    return {
      ...common, ...purchases, __typename: prefix + "FreeShipping",
      destinationSelection: d.countries.length
        ? { __typename: "DiscountCountries", countries: d.countries }
        : { __typename: "DiscountCountryAll", allCountries: true },
      async maximumShippingPrice(_args: unknown, ctx: AdminGraphqlCtx) {
        if (d.maxShippingMinor == null) return null;
        const currency = d.currency?.trim() ?? (await loadShopRow(ctx))!.currency.trim();
        return money(d.maxShippingMinor, currency);
      },
    };
  }
  if (d.kind === "buy_x_get_y") {
    return {
      ...common, __typename: prefix + "Bxgy",
      usesPerOrderLimit: null,
      customerBuys: {
        isOneTimePurchase: true, isSubscription: true,
        items: targetItems(d, "Buys"),
        value: { __typename: "DiscountQuantity", quantity: String(d.buyQuantity) },
      },
      customerGets: {
        ...purchases,
        items: targetItems({ id: d.id, ...getTargets(d) }, "Gets"),
        value: {
          __typename: "DiscountOnQuantity",
          quantity: { quantity: String(d.getQuantity) },
          effect: { __typename: "DiscountPercentage", percentage: Number(d.percentOff) / 100 },
        },
      },
    };
  }
  return {
    ...common, __typename: prefix + "Basic",
    customerGets: {
      ...purchases,
      items: targetItems(d),
      value: d.kind === "percentage"
        ? { __typename: "DiscountPercentage", percentage: Number(d.percentOff) / 100 }
        : { __typename: "DiscountAmount", amount: money(d.amountOffMinor!, d.currency!.trim()), appliesOnEachItem: false },
    },
  };
}

function codeNode(d: DiscountView) {
  // The discount's first code and the codes added to it (db/0738), counted and paged in SQL.
  let totals: ReturnType<typeof discountCodeTotals> | undefined;
  const totalsOf = (ctx: AdminGraphqlCtx) => totals ??= discountCodeTotals(ctx, d.id);
  return {
    __typename: "DiscountCodeNode",
    id: adminGid("DiscountCodeNode", d.id),
    createdAt: d.createdAt,
    codeDiscount: {
      ...discountDetails(d),
      usageLimit: d.usageLimit,
      recurringCycleLimit: d.recurringCycleLimit,
      appliesOncePerCustomer: d.oncePerCustomer,
      asyncUsageCount: async (_args: unknown, ctx: AdminGraphqlCtx) => (await totalsOf(ctx)).uses,
      codes: (args: Parameters<typeof discountCodesConnection>[2], ctx: AdminGraphqlCtx) => discountCodesConnection(ctx, d.id, args),
      codesCount: async (_args: unknown, ctx: AdminGraphqlCtx) => ({ count: (await totalsOf(ctx)).codes, precision: "EXACT" }),
    },
  };
}

const discountAliases: Record<string, string[]> = {
  code: ["code"], title: ["title"], startsAt: ["startsAt"], endsAt: ["endsAt"], usageLimit: ["usageLimit"], recurringCycleLimit: ["recurringCycleLimit"],
  percentOff: ["customerGets", "value", "percentage"], amountOffMinor: ["customerGets", "value", "discountAmount", "amount"],
  maxShippingMinor: ["maximumShippingPrice"], countries: ["destination", "countries"],
  buyQuantity: ["customerBuys", "value", "quantity"], getQuantity: ["customerGets", "value", "discountOnQuantity", "quantity"],
  minQuantity: ["minimumRequirement", "quantity", "greaterThanOrEqualToQuantity"],
  minSubtotalMinor: ["minimumRequirement", "subtotal", "greaterThanOrEqualToSubtotal"],
  productIds: ["customerGets", "items", "products", "productsToAdd"],
  collectionIds: ["customerGets", "items", "collections", "add"],
};

export function discountErrors(errors: GenericUserError[], path = codePath) {
  return errors.map((error) => {
    if (error.field?.[0] === "id") return error;
    if (error.field?.length && error.field[0] !== path[0]) {
      return { ...error, field: [...path, ...(discountAliases[error.field[0]] ?? error.field)] };
    }
    const name = error.message.split(" ")[0];
    const duplicate = error.code === "CONFLICT" && error.message.includes("unique value already exists");
    const field = duplicate ? ["code"] : discountAliases[name];
    return field && error.field?.length === 1 ? { ...error, field: [...path, ...field] } : error;
  });
}

/**
 * The owners metafieldsSet writes, each found in this shop only (by legacy id or uuid, as the queries find them). An order is found as `order(id:)` finds it, within the
 * app's order window, and its values never reach the governance ledger (governedMetafieldParams). An app needs each owner's scope (src/apps/guard.ts METAFIELD_WRITERS).
 */
const metafieldOwners = {
  Product: ["PRODUCT", findProductByGid],
  ProductVariant: ["PRODUCTVARIANT", findVariantByGid],
  Collection: ["COLLECTION", findCollectionByGid],
  Order: ["ORDER", findOrderByGid],
  Market: ["MARKET", (ctx: AdminGraphqlCtx, id: string) => simpleMetafieldOwner(ctx, "Market", id)],
} as const;

async function metafieldBody(ctx: AdminGraphqlCtx, inputs: MetafieldInput[]) {
  if (!inputs.length || inputs.length > 25) throw new UserError(400, "Provide 1 to 25 metafields", { field: metafieldsPath });
  const metafields = [];
  for (const [index, input] of inputs.entries()) {
    const path = [...metafieldsPath, String(index)];
    if (input.namespace == null) {
      throw new UserError(400, "An explicit namespace is required", { field: [...path, "namespace"], code: "BLANK" });
    }
    const owner = parseAdminGid(input.ownerId);
    const entry = owner && Object.hasOwn(metafieldOwners, owner.type) ? metafieldOwners[owner.type as keyof typeof metafieldOwners] : null;
    if (!entry) throw new UserError(400, "Expected a Product, ProductVariant, Collection, Market, or Order ID", { field: [...path, "ownerId"] });
    const [ownerType, lookup] = entry;
    const row = await lookup(ctx, input.ownerId);
    if (!row) throw new UserError(404, "Metafield owner not found", { field: [...path, "ownerId"] });
    metafields.push({ ownerType, ownerId: row.id, namespace: input.namespace, key: input.key, value: input.value, type: input.type ?? undefined, compareDigest: input.compareDigest });
  }
  return governedMetafieldParams(ctx.orgId, { metafields });
}

function metafieldErrors(errors: GenericUserError[]) {
  return errors.map((error) => {
    const path = error.field?.length === 1 && error.field[0] === "metafields"
      ? /^metafields\[\d+\](?:\.\w+)?/.exec(error.message)?.[0]
      : undefined;
    return { ...error, field: path ? fieldPath(path) : error.field?.flatMap(fieldPath) ?? null };
  });
}

export const isBasic = (row: DiscountView) => row.kind === "fixed_amount" || row.kind === "percentage";

type DiscountOperation = "activate" | "deactivate" | "delete" | "update";
type DiscountArgs = { id: string; basicCodeDiscount?: DiscountInput };

async function discountPlan(ctx: AdminGraphqlCtx, operation: DiscountOperation, args: DiscountArgs) {
  const parsed = parseTypedGid(args.id, "DiscountCodeNode");
  if (parsed?.kind !== "uuid") throw new UserError(400, "Expected a DiscountCodeNode ID", { field: "id" });
  const row = await getDiscount(ctx.db, ctx.orgId, parsed.id);
  if (row.method !== "code" || (operation === "update" && !isBasic(row))) throw new UserError(404, "Code discount not found", { field: "id" });
  const target = { id: row.id, expectedVersion: row.version };
  if (operation === "delete") return target;
  if (operation === "update") return { ...target, body: await discountBody(ctx, args.basicCodeDiscount!, row) };
  const active = operation === "activate";
  if (active) {
    const now = new Date().toISOString();
    if (row.startsAt! > now || (row.endsAt && row.endsAt <= now)) {
      throw new UserError(400, "Update the scheduled dates before activating this discount", { field: "id" });
    }
  }
  return { ...target, body: { active } };
}

function discountMutation(operation: DiscountOperation) {
  const deleting = operation === "delete";
  const action = deleting ? "cm.discount.delete" : "cm.discount.update";
  const field = operation === "update" ? codePath : ["id"];
  const failure = (errors: GenericUserError[]) => ({
    [deleting ? "deletedCodeDiscountId" : "codeDiscountNode"]: null, userErrors: discountErrors(errors),
  });
  return async (_parent: unknown, args: DiscountArgs, ctx: AdminGraphqlCtx) => {
    try {
      // Activation, deactivation and patching share an action. Bind the mutation as well as the input
      // before replaying its original snapshot, even when the discount has since been deleted.
      const graphqlDigest = paramsDigest({ operation, args });
      const prior = await findPriorGovRequest(ctx, action);
      const params = prior?.graphqlDigest === graphqlDigest ? prior : { graphqlDigest, ...await discountPlan(ctx, operation, args) };
      const done = await runGoverned(ctx, action, params, { field, allowedCodes: DISCOUNT_CODES });
      if (!done.ok) return failure(done.userErrors);
      if (deleting) return { deletedCodeDiscountId: adminGid("DiscountCodeNode", (done.result.body as { id: string }).id), userErrors: [] };
      return { codeDiscountNode: codeNode(discountReceipt(done)), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, error instanceof WriteError && error.status === 404 ? ["id"] : field, DISCOUNT_CODES);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

export const discountMetafieldMutationResolvers = {
  discountCodeActivate: discountMutation("activate"),
  discountCodeDeactivate: discountMutation("deactivate"),
  discountCodeDelete: discountMutation("delete"),
  discountCodeBasicUpdate: discountMutation("update"),

  async discountCodeBasicCreate(_parent: unknown, { basicCodeDiscount }: { basicCodeDiscount: DiscountInput }, ctx: AdminGraphqlCtx) {
    try {
      const body = await discountBody(ctx, basicCodeDiscount);
      const done = await runGoverned(ctx, "cm.discount.create", { body }, { field: codePath, allowedCodes: DISCOUNT_CODES });
      return done.ok
        ? { codeDiscountNode: codeNode(discountReceipt(done)), userErrors: [] }
        : { codeDiscountNode: null, userErrors: discountErrors(done.userErrors) };
    } catch (error) {
      const errors = mapWriteError(error, codePath, DISCOUNT_CODES);
      if (!errors) throw error;
      return { codeDiscountNode: null, userErrors: discountErrors(errors) };
    }
  },

  async metafieldsSet(_parent: unknown, { metafields }: { metafields: MetafieldInput[] }, ctx: AdminGraphqlCtx) {
    try {
      const { body, orderValues } = await metafieldBody(ctx, metafields);
      const done = await withOrderMetafieldValues(ctx.orgId, orderValues, () =>
        runGoverned(ctx, "cm.metafield.set", { body }, { field: metafieldsPath, allowedCodes: METAFIELD_CODES }));
      if (!done.ok) return { metafields: null, userErrors: metafieldErrors(done.userErrors) };
      // A run shows an order's value once (done.result.once); a replay of the same request has only the stored result, which keeps none: the caller sent it again.
      const result = (done.result.once ?? done.result.body) as Awaited<ReturnType<typeof setMetafields>>;
      const observedAt = done.request.firstRunAt ?? done.request.createdAt;
      const nodes = result.metafields.map((m, i) => metafieldNode({
        ...m, orgId: ctx.orgId, value: m.value ?? normalizeValue(m.type, metafields[i].value),
        createdAt: m.createdAt ?? observedAt, updatedAt: m.updatedAt ?? observedAt,
      }));
      return { metafields: nodes, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, metafieldsPath, METAFIELD_CODES);
      if (!errors) throw error;
      return { metafields: null, userErrors: metafieldErrors(errors) };
    }
  },
};

export function discountNodeOf(row: DiscountView) {
  return row.method === "code" ? codeNode(row) : null;
}

export const discountQueryResolvers = {
  async codeDiscountNodeByCode(_parent: unknown, { code }: { code: string }, ctx: AdminGraphqlCtx) {
    const entered = storedCodeAs(code.trim());
    if (!entered) return null;
    const [row] = await ctx.db.select({ id: discountCodes.id }).from(discountCodes)
      .where(and(eq(discountCodes.orgId, ctx.orgId), eq(discountCodes.code, entered)))
      .unionAll(ctx.db.select({ id: discountRedeemCodes.discountId }).from(discountRedeemCodes)
        .where(and(eq(discountRedeemCodes.orgId, ctx.orgId), eq(discountRedeemCodes.code, entered))));
    return row ? lookupDiscount(ctx, row.id) : null;
  },
  async codeDiscountNode(_parent: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) {
    const parsed = parseTypedGid(id, "DiscountCodeNode");
    return parsed?.kind === "uuid" ? lookupDiscount(ctx, parsed.id) : null;
  },
};

async function lookupDiscount(ctx: AdminGraphqlCtx, id: string) {
  try {
    return discountNodeOf(await getDiscount(ctx.db, ctx.orgId, id));
  } catch (error) {
    if (error instanceof WriteError && error.status === 404) return null;
    throw error;
  }
}
