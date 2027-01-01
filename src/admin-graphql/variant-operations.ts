import { and, eq, inArray } from "drizzle-orm";
import { assertKnownKeys, userError, variantInput } from "../admin/input.ts";
import { customsCodes } from "./inventory-properties.ts";
import { memberVersions, variantMembers } from "../admin/remove-unreferenced.ts";
import { checkBatchSize, productMediaRows, reorderedMembers } from "../admin/variant-batches.ts";
import { productOptions, productOptionValues, variants } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { minorAsNumber } from "../money/money.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { parseAdminGid, parseMoneyToMinor, parseTypedGid, weightToGrams } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { findProductByGid, loadShopRow, MEDIA_TYPENAME, productNode, variantNode } from "./queries.ts";

type Member = Awaited<ReturnType<typeof variantMembers>>[number];
type Choices = { id?: string; name?: string; optionId?: string; optionName?: string; linkedMetafieldValue?: string };
type NewVariant = {
  optionValues?: Choices[]; mediaId?: string; price?: unknown; compareAtPrice?: unknown; taxable?: boolean;
  barcodes?: { value: string; type?: string }[]; inventoryPolicy?: "DENY" | "CONTINUE";
  inventoryItem?: {
    sku?: string; tracked?: boolean; requiresShipping?: boolean; cost?: unknown;
    harmonizedSystemCode?: string; countryCodeOfOrigin?: string; provinceCodeOfOrigin?: string;
    countryHarmonizedSystemCodes?: { countryCode?: string | null; harmonizedSystemCode: string }[];
    measurement?: { weight?: { value: number; unit: string } };
  };
};
type CreateArgs = {
  productId: string; variants: NewVariant[]; media?: unknown[];
  strategy?: "DEFAULT" | "PRESERVE_STANDALONE_VARIANT" | "REMOVE_STANDALONE_VARIANT";
};
type DeleteArgs = { productId: string; variantsIds: string[] };
type ReorderArgs = { productId: string; positions: { id: string; position: number }[] };

function byGid<T extends { id: string; legacyId: bigint }>(rows: T[], gid: string, type: string) {
  const key = parseTypedGid(gid, type);
  return key && rows.find((row) => key.kind === "legacy" ? row.legacyId === key.legacyId : row.id === key.id);
}

export function mediaByGid(rows: Awaited<ReturnType<typeof productMediaRows>>, gid: string) {
  const parsed = parseAdminGid(gid);
  const row = parsed && byGid(rows, gid, parsed.type);
  return row && MEDIA_TYPENAME[row.kind] === parsed?.type ? row : null;
}

function minor(value: unknown, currency: string, path: string[]) {
  const amount = parseMoneyToMinor(value, currency);
  if (amount === null || amount > Number.MAX_SAFE_INTEGER) throw userError(400, path, "Invalid money amount", "INVALID_INPUT");
  if (amount < 0n) throw userError(400, path, "Amount cannot be negative", "NEGATIVE_PRICE_VALUE");
  return minorAsNumber(amount);
}

async function createBody(ctx: AdminGraphqlCtx, productId: string, rows: Member[], args: CreateArgs) {
  checkBatchSize(args.variants.length, "variants");
  if (args.media?.length) throw userError(400, ["media"], "Upload product media separately", "INVALID_INPUT");
  const currency = (await loadShopRow(ctx))!.currency.trim();
  const assets = args.variants.some((item) => item.mediaId != null) ? await productMediaRows(ctx.db, ctx.orgId, productId) : [];
  const options = await ctx.db.select().from(productOptions)
    .where(and(eq(productOptions.orgId, ctx.orgId), eq(productOptions.productId, productId)));
  const values = options.length ? await ctx.db.select().from(productOptionValues)
    .where(and(eq(productOptionValues.orgId, ctx.orgId), inArray(productOptionValues.optionId, options.map((o) => o.id)))) : [];
  const isDefault = rows[0]?.title === "Default Title" && (!options.length || (options.length === 1 && options[0].name === "Title"));
  const replace = rows.length === 1 && (args.strategy === "REMOVE_STANDALONE_VARIANT"
    || (isDefault && args.strategy !== "PRESERVE_STANDALONE_VARIANT"));
  const replacingDefault = replace && isDefault;
  const combinations = new Set<string>();
  let expectedNamesKey: string | undefined;
  const items = args.variants.map((item, index) => {
    const path = ["variants", String(index)];
    const prefix = path.join(".");
    assertKnownKeys(item, ["optionValues", "mediaId", "price", "compareAtPrice", "taxable", "barcodes", "inventoryPolicy", "inventoryItem"], prefix);
    const asset = item.mediaId == null ? null : mediaByGid(assets, item.mediaId);
    if (item.mediaId != null && !asset) {
      throw userError(400, [...path, "mediaId"], "Media must belong to this product", "MUST_BE_FOR_THIS_PRODUCT");
    }
    const picks = (item.optionValues ?? []).map((choice, i) => {
      const field = [...path, "optionValues", String(i)];
      if (choice.linkedMetafieldValue != null) throw userError(400, field, "Linked options are unsupported", "INVALID_INPUT");
      const value = choice.id != null ? byGid(values, choice.id, "ProductOptionValue") : null;
      const option = choice.optionId != null ? byGid(options, choice.optionId, "ProductOption")
        : options.find((o) => value ? o.id === value.optionId : o.name === choice.optionName);
      if ((choice.id != null && !value) || (choice.optionId != null && !option)
        || (value && (option?.id !== value.optionId || (choice.name != null && choice.name !== value.name)))
        || (option && choice.optionName != null && option.name !== choice.optionName)) {
        throw userError(400, field, "Option and value must match this product", "MUST_BE_FOR_THIS_PRODUCT");
      }
      const name = option?.name ?? choice.optionName;
      const selected = value?.name ?? choice.name;
      if (!name || !selected || (options.length > 0 && !option && !replacingDefault)) {
        throw userError(400, field, "Supply a product option and its value", "NEED_TO_ADD_OPTION_VALUES");
      }
      return { name, value: selected };
    });
    if (!picks.length || picks.length > 3 || (options.length && !replacingDefault && options.length !== picks.length)) {
      throw userError(400, [...path, "optionValues"], "Supply one value for each of up to three options", "NEED_TO_ADD_OPTION_VALUES");
    }
    if (replacingDefault) {
      const namesKey = JSON.stringify([...new Set(picks.map((p) => p.name))].sort());
      if (expectedNamesKey === undefined) expectedNamesKey = namesKey;
      else if (expectedNamesKey !== namesKey) {
        throw userError(400, [...path, "optionValues"], "Supply the same option names for every variant", "NEED_TO_ADD_OPTION_VALUES");
      }
    }
    const combination = JSON.stringify([...picks].sort((a, b) => a.name.localeCompare(b.name)));
    if (combinations.has(combination)) throw userError(400, path, "Duplicate variant options", "VARIANT_ALREADY_EXISTS");
    combinations.add(combination);

    const inv = item.inventoryItem ?? {};
    assertKnownKeys(inv, ["sku", "tracked", "requiresShipping", "cost", "measurement", "countryCodeOfOrigin", "harmonizedSystemCode", "countryHarmonizedSystemCodes", "provinceCodeOfOrigin"], prefix + ".inventoryItem");
    if (inv.measurement) assertKnownKeys(inv.measurement, ["weight"], prefix + ".inventoryItem.measurement");
    const weight = inv.measurement?.weight;
    if (weight && weight.value < 0) throw userError(400, [...path, "inventoryItem", "measurement", "weight"], "Weight cannot be negative", "INVALID_INPUT");
    const barcode = item.barcodes?.[0];
    if ((item.barcodes?.length ?? 0) > 1 || barcode?.type != null) {
      throw userError(400, [...path, "barcodes"], "Only one untyped barcode is supported", "INVALID_INPUT");
    }
    if (barcode && !barcode.value.trim()) throw userError(400, [...path, "barcodes"], "Barcode cannot be blank", "BLANK_BARCODE_VALUE");
    const patch = {
      options: picks, mediaId: asset?.id,
      priceMinor: minor(item.price ?? "0", currency, [...path, "price"]),
      compareAtMinor: item.compareAtPrice == null ? undefined : minor(item.compareAtPrice, currency, [...path, "compareAtPrice"]),
      taxable: item.taxable ?? undefined, inventoryPolicy: item.inventoryPolicy?.toLowerCase(), barcode: barcode?.value,
      sku: inv.sku, inventoryTracked: inv.tracked ?? undefined, requiresShipping: inv.requiresShipping ?? undefined,
      weightGrams: weight && weightToGrams(weight.value, weight.unit),
      costMinor: inv.cost == null ? undefined : minor(inv.cost, currency, [...path, "inventoryItem", "cost"]),
      countryOfOrigin: inv.countryCodeOfOrigin ?? undefined, provinceOfOrigin: inv.provinceCodeOfOrigin ?? undefined,
      ...customsCodes(inv, [...path, "inventoryItem"]),
    };
    variantInput(patch, { prefix });
    return { ...patch, mediaKind: asset?.kind };
  });
  return { currency, items, ...(replace ? { replaceId: rows[0].id } : {}) };
}

function deleteBody(_ctx: AdminGraphqlCtx, _productId: string, rows: Member[], args: DeleteArgs) {
  checkBatchSize(args.variantsIds.length, "variantsIds");
  const ids = new Set<string>();
  for (const [i, gid] of args.variantsIds.entries()) {
    const row = byGid(rows, gid, "ProductVariant");
    if (!row || ids.has(row.id)) {
      throw userError(400, ["variantsIds", i], "Supply distinct variants of this product", "AT_LEAST_ONE_VARIANT_DOES_NOT_BELONG_TO_THE_PRODUCT");
    }
    ids.add(row.id);
  }
  if (ids.size === rows.length) throw userError(400, ["variantsIds"], "Keep at least one variant", "CANNOT_DELETE_LAST_VARIANT");
  return { ids: [...ids] };
}

function reorderBody(_ctx: AdminGraphqlCtx, _productId: string, rows: Member[], args: ReorderArgs) {
  const positions = args.positions.map(({ id, position }) => ({ id: byGid(rows, id, "ProductVariant")?.id ?? "", position }));
  reorderedMembers(rows, positions);
  return { positions };
}

type MediaArgs = { productId: string; variantMedia: { variantId: string; mediaIds: string[] }[] };
const mediaCodes = [
  "PRODUCT_VARIANT_DOES_NOT_EXIST_ON_PRODUCT", "PRODUCT_VARIANT_SPECIFIED_MULTIPLE_TIMES", "TOO_MANY_MEDIA_PER_INPUT_PAIR",
  "MEDIA_DOES_NOT_EXIST_ON_PRODUCT", "PRODUCT_VARIANT_ALREADY_HAS_MEDIA", "MEDIA_IS_NOT_ATTACHED_TO_VARIANT",
];

async function mediaBody(ctx: AdminGraphqlCtx, productId: string, rows: Member[], args: MediaArgs) {
  checkBatchSize(args.variantMedia.length, "variantMedia");
  const items = await productMediaRows(ctx.db, ctx.orgId, productId);
  const links = args.variantMedia.map(({ variantId, mediaIds }, i) => {
    const row = byGid(rows, variantId, "ProductVariant");
    const path = ["variantMedia", i];
    if (!row) throw userError(400, [...path, "variantId"], "Variant not found on this product.", "PRODUCT_VARIANT_DOES_NOT_EXIST_ON_PRODUCT");
    if (mediaIds.length !== 1) {
      throw userError(400, [...path, "mediaIds"], "Provide one media item per variant.", mediaIds.length ? "TOO_MANY_MEDIA_PER_INPUT_PAIR" : "INVALID");
    }
    const item = mediaByGid(items, mediaIds[0]);
    if (!item) throw userError(400, [...path, "mediaIds", 0], "Media not found on this product.", "MEDIA_DOES_NOT_EXIST_ON_PRODUCT");
    return { variantId: row.id, mediaId: item.id, kind: item.kind };
  });
  return { links };
}

type Action = "cm.variant.append_media" | "cm.variant.detach_media" | "cm.variant.bulk_create" | "cm.variant.bulk_delete" | "cm.variant.bulk_reorder";

function batch<Args extends { productId: string }>(
  action: Action, field: string, fallbackCode: string, codes: string[],
  plan: (ctx: AdminGraphqlCtx, productId: string, rows: Member[], args: Args) => Params | Promise<Params>,
) {
  const allowedCodes = new Set(["PRODUCT_DOES_NOT_EXIST", "PENDING_APPROVAL", "GOVERNANCE_DENIED", fallbackCode, ...codes]);
  const opts = { field: [field], allowedCodes, fallbackCode };
  return async (_parent: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const product = await findProductByGid(ctx, args.productId);
    if (!product) return { userErrors: [{ field: ["productId"], message: "Product does not exist", code: "PRODUCT_DOES_NOT_EXIST" }] };
    const digest = paramsDigest(args);
    const prior = await findPriorGovRequest(ctx, action);
    let params: Params;
    if (prior) {
      if (prior.digest !== digest || prior.productId !== product.id) {
        return { userErrors: [{ field: [field], message: "Idempotency key already used with different parameters", code: fallbackCode || null }] };
      }
      params = prior;
    } else {
      const rows = await variantMembers(ctx.db, ctx.orgId, product.id);
      try {
        const body = await plan(ctx, product.id, rows, args);
        params = { productId: product.id, expectedVersion: product.version, variantVersions: memberVersions(rows), body, digest };
      } catch (error) {
        const userErrors = mapWriteError(error, [field], allowedCodes, fallbackCode);
        if (!userErrors) throw error;
        return { userErrors: userErrors.map((e) => ({ ...e, code: e.code || null })) };
      }
    }
    const ran = await runGoverned(ctx, action, params, opts);
    if (!ran.ok) return { userErrors: ran.userErrors.map((e) => ({ ...e, code: e.code || null })) };
    ctx.memo.clear();
    const fresh = await findProductByGid(ctx, args.productId);
    if (!fresh) return { userErrors: [] };
    const ids = (ran.result.body as { variantIds?: string[] }).variantIds ?? [];
    const added = ids.length ? await ctx.db.select().from(variants)
      .where(and(eq(variants.orgId, ctx.orgId), eq(variants.productId, fresh.id), inArray(variants.id, ids))) : [];
    const byId = new Map(added.map((row) => [row.id, row]));
    return {
      product: productNode(ctx, fresh),
      productVariants: ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [variantNode(ctx, row, fresh)] : [];
      }),
      userErrors: [],
    };
  };
}

export const variantMutationResolvers = {
  productVariantAppendMedia: batch("cm.variant.append_media", "variantMedia", "INVALID", mediaCodes, mediaBody),
  productVariantDetachMedia: batch("cm.variant.detach_media", "variantMedia", "INVALID", mediaCodes, mediaBody),
  productVariantsBulkCreate: batch("cm.variant.bulk_create", "variants", "INVALID_INPUT", [
    "VARIANT_ALREADY_EXISTS", "NEGATIVE_PRICE_VALUE", "NEED_TO_ADD_OPTION_VALUES", "BLANK_BARCODE_VALUE",
    "MUST_BE_FOR_THIS_PRODUCT", "UNSUPPORTED_COMBINED_LISTING_PARENT_OPERATION",
  ], createBody),
  // Shopify's delete error enum has no general error case, and its code field is nullable.
  productVariantsBulkDelete: batch("cm.variant.bulk_delete", "variantsIds", "", [
    "AT_LEAST_ONE_VARIANT_DOES_NOT_BELONG_TO_THE_PRODUCT", "CANNOT_DELETE_LAST_VARIANT", "UNSUPPORTED_COMBINED_LISTING_PARENT_OPERATION",
  ], deleteBody),
  productVariantsBulkReorder: batch("cm.variant.bulk_reorder", "positions", "GENERIC_ERROR", [
    "DUPLICATED_VARIANT_ID", "INVALID_POSITION", "MISSING_VARIANT",
  ], reorderBody),
};
