// Query resolvers and domain-to-Shopify node mappers for the Admin GraphQL API.
// Every query scopes strictly by ctx.orgId and respects ctx.canReadPii (agent keys without customer_pii).
import { publicCartToken, shopperCheckoutId } from "../cart/public-token.ts";
import { paymentGatewayNames } from "../orders/payment-details.ts";
import { orderCancelResultNode } from "./order-cancel.ts";
import { tenderNode } from "./tender.ts";
import { orderPaymentTerms, paymentTermsNode } from "./payment-terms.ts";
import { webPixelNode } from "./web-pixels.ts";
import { savedMethodNode } from "./saved-methods.ts";
import { customerConsentFields } from "./customer-consent.ts";
import { discountQueryResolvers } from "./discount-metafields.ts";
import { resolveAutomaticNode, resolveDiscountNode } from "./automatic-discounts.ts";
import { resolvePurchaseNode } from "./purchase-orders.ts";
import { publishableFields, resolvePublicationNode } from "./publications.ts";
import { resolveCartTransformNode } from "./cart-transforms.ts";
import { resolvePaymentCustomizationNode } from "./payment-customizations.ts";
import { resolveDeliveryCustomizationNode } from "./delivery-customizations.ts";
import { resolveValidationNode } from "./validations.ts";
import { resolveMarketCatalogNode } from "./market-catalogs.ts";
import { productPricing, variantPricing } from "./contextual-pricing.ts";
import { resolveMarketRelationshipNode } from "./market-relationships.ts";
import { resolveMarketNode } from "./markets.ts";
import { domainPresence } from "./market-web-presences.ts";
import { resolveTransferNode } from "./inventory-transfers.ts";
import { resolveOrderEditNode } from "./order-edits.ts";
import { linkedReturnNode, resolveReturnNode, returnOrderResolvers, type ReturnContext } from "./returns.ts";
import { resolveReverseNode } from "./reverse.ts";
import { resolveShipmentEvent, shipmentEvents } from "./shipments.ts";
import { shipmentLocationScope } from "./shipment-scopes.ts";
import { resolveDraftOrderNode } from "./draft-orders.ts";
import { resolveEditorialNode } from "./editorial.ts";
import { deactivationAlert } from "./inventory-activation.ts";
import { resolveDeliveryNode } from "./delivery-profiles.ts";
import { inventoryProperties, levelQuantity } from "./inventory-properties.ts";
import { policiesForShop, resolveShopPolicyNode } from "./shop-policies.ts";
import { locationDetails } from "./locations.ts";
import { resolveNavigationNode } from "./navigation.ts";
import { resolveTaxonomyNode, taxonomyCategoryById, taxonomyNode } from "./taxonomy.ts";
import { resolveMetafieldDefinitionNode, resolveStandardTemplateNode } from "./metafield-definitions.ts";
import { resolveGiftCardNode } from "./gift-cards.ts";
import { resolveSavedSearchNode } from "./saved-searches.ts";
import { resolveSegmentNode } from "./segments.ts";
import { resolveMetaobjectNode, resolveMetaobjectDefinitionNode } from "./metaobjects.ts";
import { resolveBulkOperationNode } from "./bulk-operations.ts";
import { publicApiVersions } from "../http/api-version.ts";
import { shopIdOf } from "../shop/domain.ts";
import { and, asc, desc, eq, gte, inArray, isNull, like, ne, sql } from "drizzle-orm";
import { fileNode, sourceFilename } from "./file-nodes.ts";
import { fileTypes } from "../content/file-batches.ts";
import { ordersCutoff } from "../apps/guard.ts";
import {
  files, govRequests, checkouts, collectionProducts, collections, customerAddresses, customers, fulfillmentHolds, fulfillmentLines, fulfillmentOrders, fulfillments,
  inventoryLevels, locations, media, orderDiscounts, orderEdits, orderLines, orders, paymentAccounts, paymentTransactions, providerOperations,
  productOptions, productOptionValues, products, refundLines, refundPlans, refunds, returnDispositions, returnLines, returns, shops, variantOptionValues, variants,
} from "../db/schema.ts";
import { foLineStates, readSnapshot } from "../fulfillment/orders.ts";
import { findFulfillmentOrderNode } from "./fulfillment-services.ts";
import { decimal, inboundGid, iso, money, truncate } from "../format.ts";
import { multiplyMinor, negateMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { placedLineNet, placedLineNetUnit, shopFulfillmentMoney, shopOrderLines, shopPaymentMoney } from "../money/shopify.ts";
import type { ShopLineMoney } from "../money/shopify.ts";
import { cancelReservation } from "../orders/common.ts";
import { readCaptureBalance } from "../orders/capture.ts";
import { fraudGate } from "../fraud/store.ts";
import { manualPaymentRefusal } from "../orders/manual-payment.ts";
import { currentOrderMoney, currentTotal, displayCurrentTotal, importedSubtotal, importedSubtotals, orderSubtotals } from "../orders/edit.ts";
import { linePrice, ownLineDiscounts, pricesHoldTax, shopperPrices, shownTaxesIncluded, refundExcess, shopifyCharges, shopifyFulfillment, shopifyTotalMinor, shopifyTransactionAmount, spreadLineDiscount } from "../orders/imported-refunds.ts";
import { orderLineGroupId } from "../orders/line-item-group.ts";
import { displayOrderName } from "../orders/name.ts";
import { marketRefundLedger, refundGroups, refundHistoryAt, refundParts, refundRequestIds, refundTransactions } from "../orders/shopify-refunds.ts";
import type { RefundGroup } from "../orders/shopify-refunds.ts";
import { ACTIVE_FULFILLMENT, orderLineColumns, orderedQuantity } from "../orders/state.ts";
import type { LineState } from "../orders/state.ts";
import { shopSettings } from "../shop/settings.ts";
import { resolveAbandonedCheckoutNode } from "./abandoned-checkouts.ts";
import { resolveMetafieldNode } from "./metafield-references.ts";
import { merchantMetafields } from "./merchant-metafields.ts";
import { countResult, customerPage, orderPage, productPage, resourceCount, variantPage } from "./connections.ts";
import { planGroupFields } from "./selling-plan-groups.ts";
import type { CountArgs, SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { batched, once } from "./context.ts";
import { adminGid, derivedLegacyId, inventoryLevelGid, isMarketOrder, narrowDerivedId, moneyBag, orderMoney, parseAdminGid, parseInventoryLevelGid, parseTypedGid } from "./gids.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import type { OrderMoney } from "./gids.ts";
import { isEnumType, type GraphQLResolveInfo } from "graphql";
import { countryName, type MailingAddress } from "../orders/address.ts";
import { catalogMembership, catalogTranslations, combinedListingRole, listingVariants, onlineStock, parentProductScope } from "./catalog-details.ts";
import { emptyConnection, encodeAdminCursor, paginate, checkInputSize } from "./paging.ts";
import type { PageArgs } from "./paging.ts";
import { externalVideoOf, playableSources, stillOf } from "../catalog/media-view.ts";
import { evalSearch, matchBool, matchDate, matchId, matchTag, matchText, parseSearchQuery } from "./search.ts";

type ShopRow = typeof shops.$inferSelect;
type ProductRow = typeof products.$inferSelect;
type VariantRow = typeof variants.$inferSelect;
type MediaRow = typeof media.$inferSelect;
type CollectionRow = typeof collections.$inferSelect;
type OrderRow = typeof orders.$inferSelect;
type OrderLineRow = typeof orderLines.$inferSelect;
type TransactionRow = typeof paymentTransactions.$inferSelect;
type FulfillmentRow = typeof fulfillments.$inferSelect;
type FulfillmentOrderRow = typeof fulfillmentOrders.$inferSelect;
type CustomerRow = typeof customers.$inferSelect;
type AddressRow = typeof customerAddresses.$inferSelect;
type LocationRow = typeof locations.$inferSelect;
type InventoryLevelRow = typeof inventoryLevels.$inferSelect;

type Json = Record<string, unknown>;

// ---- shared loaders -------------------------------------------------------------------------

export function loadShopRow(ctx: AdminGraphqlCtx): Promise<ShopRow | undefined> {
  return once(ctx, "shop", async () => {
    const [row] = await ctx.db.select().from(shops).where(eq(shops.orgId, ctx.orgId));
    return row;
  });
}

async function shopCurrency(ctx: AdminGraphqlCtx): Promise<string> {
  return (await loadShopRow(ctx))?.currency.trim() ?? "USD";
}

function loadAllLocations(ctx: AdminGraphqlCtx): Promise<LocationRow[]> {
  return once(ctx, "locations", () =>
    ctx.db.select().from(locations).where(eq(locations.orgId, ctx.orgId)).orderBy(desc(locations.isDefault), asc(locations.id)),
  );
}

async function loadLocationMap(ctx: AdminGraphqlCtx): Promise<Map<string, LocationRow>> {
  return new Map((await loadAllLocations(ctx)).map((l) => [l.id, l]));
}

// ---- address formatting ---------------------------------------------------------------------

function formatAddressLines(addr: {
  name?: string | null; firstName?: string | null; lastName?: string | null; company?: string | null;
  address1?: string | null; address2?: string | null; city?: string | null;
  province?: string | null; provinceCode?: string | null; zip?: string | null; country?: string | null; countryCode?: string | null;
}, opts?: { withName?: boolean | null; withCompany?: boolean | null }): string[] {
  const lines: string[] = [];
  const name = addr.name ?? [addr.firstName, addr.lastName].filter(Boolean).join(" ").trim();
  if (opts?.withName && name) lines.push(name);
  if (opts?.withCompany !== false && addr.company) lines.push(addr.company);
  if (addr.address1) lines.push(addr.address1);
  if (addr.address2) lines.push(addr.address2);
  const cityLine = [addr.city, addr.provinceCode ?? addr.province, addr.zip].filter(Boolean).join(" ").trim();
  if (cityLine) lines.push(cityLine);
  const country = addr.country ?? addr.countryCode;
  if (country) lines.push(country);
  return lines;
}

function addressProjection(a: MailingAddress, id: string | bigint, createdAt: Date | null) {
  const country = a.country ?? countryName(a.countryCode);
  return {
    __typename: "MailingAddress",
    id: adminGid("MailingAddress", id),
    createdAt: createdAt ? iso(createdAt) : null,
    // Neither a customer address nor a checkout snapshot stores validated coordinates.
    coordinatesValidated: false,
    firstName: a.firstName,
    lastName: a.lastName,
    name: a.name,
    company: a.company,
    address1: a.address1,
    address2: a.address2,
    city: a.city,
    province: a.province,
    provinceCode: a.provinceCode,
    country,
    // db/0519 preserved imported codes like CAN. Only emit values the API enum accepts.
    countryCodeV2: (_args: unknown, _ctx: AdminGraphqlCtx, info: GraphQLResolveInfo) =>
      a.countryCode && isEnumType(info.returnType) && info.returnType.getValue(a.countryCode) ? a.countryCode : null,
    zip: a.zip,
    phone: a.phone,
    formattedArea: [a.city, a.province ?? a.provinceCode, country].filter(Boolean).join(", ") || null,
    formatted: (args?: { withName?: boolean | null; withCompany?: boolean | null }) => formatAddressLines(a, args),
  };
}

/** Snapshot addresses have no independent creation time, even if copied from the customer's address book. */
export function mailingAddressNode(a: MailingAddress | null, idSuffix: string) {
  return a ? addressProjection(a, idSuffix, null) : null;
}

export function addressRowNode(a: AddressRow) {
  const countryCode = a.countryCode.trim();
  return addressProjection({
    firstName: a.firstName, lastName: a.lastName, name: [a.firstName, a.lastName].filter(Boolean).join(" ") || null,
    company: a.company, address1: a.address1, address2: a.address2, city: a.city, province: a.zoneCode, provinceCode: a.zoneCode,
    country: countryName(countryCode), countryCode, zip: a.zip, phone: a.phone,
  }, a.legacyId, a.createdAt);
}

async function savedAddressNode(ctx: AdminGraphqlCtx, rawId: string) {
  if (!ctx.canReadPii || (ctx.credential.app && !ctx.credential.app.scopes.has("read_customers"))) return null;
  const key = parseTypedGid(rawId, "MailingAddress");
  if (!key) return null;
  const a = customerAddresses;
  const [row] = await ctx.db.select({ address: a }).from(a)
    .innerJoin(customers, and(eq(customers.orgId, a.orgId), eq(customers.id, a.customerId)))
    .where(and(eq(a.orgId, ctx.orgId), isNull(customers.redactedAt),
      key.kind === "legacy" ? eq(a.legacyId, key.legacyId) : eq(a.id, key.id)));
  return row ? addressRowNode(row.address) : null;
}

function isoCountryCode(raw: string | null | undefined, fallback = "US"): string {
  const trimmed = raw?.trim().toUpperCase();
  return trimmed && /^[A-Z]{2}$/.test(trimmed) ? trimmed : fallback;
}

// ---- Shop -----------------------------------------------------------------------------------

export async function shopNode(ctx: AdminGraphqlCtx) {
  const shop = await loadShopRow(ctx);
  const settings = shopSettings(ctx.orgId);
  const publicUrl = settings.urls.publicUrl ?? "https://shop.archway.local";
  const storefrontUrl = settings.urls.storefrontOrigin ?? settings.urls.storefrontUrl ?? publicUrl;
  const host = (() => { try { return new URL(storefrontUrl).host; } catch { return `${shop?.handle ?? "shop"}.myshopify.com`; } })();
  // The permanent domain (db/0844) when the shop has one; a shop made before it keeps the host of its public URL.
  const myshopifyDomain = shop?.myshopifyDomain ?? (() => { try { return new URL(publicUrl).host; } catch { return `${shop?.handle ?? "shop"}.myshopify.com`; } })();
  const currency = shop?.currency.trim() ?? "USD";
  const fmt = shop?.moneyFormat ?? "${{amount}}";
  const addr = (shop?.address ?? {}) as Record<string, string | undefined>;
  const countryCode = isoCountryCode(addr.countryCode ?? addr.country, isoCountryCode(shop?.country, "US"));
  const createdAt = iso(shop?.createdAt ?? new Date(0));

  return {
    __typename: "Shop",
    ...merchantMetafields(ctx, "SHOP", ctx.orgId),
    shopPolicies: () => policiesForShop(ctx),
    // The shop's own stable id, the one its webhooks carry (shop/domain.ts shopIdOf).
    id: adminGid("Shop", shopIdOf(ctx.orgId)),
    name: shop?.name ?? "",
    email: shop?.email ?? shop?.contactEmail ?? "",
    contactEmail: shop?.contactEmail ?? shop?.email ?? "",
    myshopifyDomain,
    url: storefrontUrl,
    primaryDomain: {
      __typename: "Domain",
      ...domainPresence(ctx),
      id: adminGid("Domain", derivedLegacyId(`${ctx.orgId}:domain:${host}`)),
      host,
      url: storefrontUrl,
      sslEnabled: storefrontUrl.startsWith("https:"),
      createdAt,
    },
    currencyCode: currency,
    currencyFormats: {
      moneyFormat: fmt,
      moneyWithCurrencyFormat: `${fmt} ${currency}`,
      moneyInEmailsFormat: fmt,
      moneyWithCurrencyInEmailsFormat: `${fmt} ${currency}`,
    },
    ianaTimezone: shop?.ianaTimezone ?? "UTC",
    billingAddress: {
      address1: addr.address1 ?? null,
      address2: addr.address2 ?? null,
      city: addr.city ?? null,
      company: addr.company ?? shop?.name ?? null,
      country: addr.country ?? countryCode,
      countryCodeV2: countryCode,
      phone: addr.phone ?? null,
      province: addr.province ?? null,
      provinceCode: addr.provinceCode ?? null,
      zip: addr.zip ?? null,
      formatted: (args?: { withCompany?: boolean | null }) => formatAddressLines({
        company: addr.company ?? shop?.name ?? null, address1: addr.address1 ?? null, address2: addr.address2 ?? null,
        city: addr.city ?? null, province: addr.province ?? null, provinceCode: addr.provinceCode ?? null,
        zip: addr.zip ?? null, country: addr.country ?? countryCode, countryCode,
      }, { withCompany: args?.withCompany }),
    },
    description: shop?.brandShortDescription ?? null,
    createdAt,
    updatedAt: createdAt,
  };
}

// ---- Media ----------------------------------------------------------------------------------

export const MEDIA_TYPENAME = { image: "MediaImage", video: "Video", external_video: "ExternalVideo", model_3d: "Model3d" } as const;
const MEDIA_CONTENT_TYPE = { image: "IMAGE", video: "VIDEO", external_video: "EXTERNAL_VIDEO", model_3d: "MODEL_3D" } as const;

function imageObject(m: { imageLegacyId?: bigint | null; legacyId?: bigint | null; url: string; alt: string | null; width: number | null; height: number | null }, createdAt?: Date) {
  const idNum = m.imageLegacyId ?? m.legacyId;
  return {
    id: idNum != null ? adminGid("ProductImage", idNum) : null,
    url: m.url,
    originalSrc: m.url,
    src: m.url,
    altText: m.alt,
    width: m.width,
    height: m.height,
    createdAt: createdAt ? iso(createdAt) : null,
  };
}

/** The picture that stands for a media row, or null. A preview is not a ProductImage, so it has no ids. */
function stillObject(m: MediaRow, createdAt: Date) {
  const still = stillOf(m);
  return still && imageObject(still, createdAt);
}

export function mediaNode(m: MediaRow, createdAt: Date) {
  const typename = MEDIA_TYPENAME[m.kind];
  const img = stillObject(m, createdAt);
  const base = {
    __typename: typename,
    id: adminGid(typename, m.legacyId),
    alt: m.alt,
    mediaContentType: MEDIA_CONTENT_TYPE[m.kind],
    status: "READY",
    preview: { image: img, status: "READY" },
    createdAt: iso(createdAt),
    updatedAt: iso(createdAt),
    fileStatus: "READY", fileErrors: [],
    mediaErrors: [],
    mediaWarnings: [],
  };
  switch (m.kind) {
    case "image":
      return { ...base, image: img, mimeType: m.mimeType ?? "image/jpeg", originalSource: { url: m.url, fileSize: null } };
    case "video": {
      const [source] = playableSources({ ...m, sources: [] });
      return {
        ...base, filename: sourceFilename(m.url),
        originalSource: { ...source, width: source.width ?? 0, height: source.height ?? 0, fileSize: null },
        sources: playableSources(m).map((s) => ({ ...s, width: s.width ?? 0, height: s.height ?? 0, fileSize: null })),
      };
    }
    case "external_video":
      return { ...base, ...externalVideoOf(m.url) };
    case "model_3d": {
      const sources = playableSources(m).map(({ url, mimeType, format }) => ({ url, mimeType, format, filesize: 0 }));
      return { ...base, filename: sourceFilename(m.url), sources, originalSource: sources.find((source) => source.url === m.url) ?? null };
    }
  }
}

// ---- Locations & Inventory ------------------------------------------------------------------

export function locationNode(ctx: AdminGraphqlCtx, loc: LocationRow) {
  const addr = loc.address ?? {};
  const countryCode = (addr.countryCode ?? addr.country ?? null)?.toUpperCase() ?? null;
  return {
    __typename: "Location",
    ...locationDetails(ctx, loc),
    id: adminGid("Location", loc.id),
    legacyResourceId: derivedLegacyId(loc.id),
    name: loc.name,
    isActive: loc.active,
    fulfillsOnlineOrders: loc.fulfillsOnlineOrders,
    address: {
      address1: addr.address1 ?? null,
      address2: addr.address2 ?? null,
      city: addr.city ?? null,
      country: addr.country ?? countryCode,
      countryCode,
      phone: addr.phone ?? null,
      province: addr.province ?? null,
      provinceCode: addr.provinceCode ?? null,
      zip: addr.zip ?? null,
      formatted: formatAddressLines({
        address1: addr.address1 ?? null, address2: addr.address2 ?? null, city: addr.city ?? null,
        province: addr.province ?? null, provinceCode: addr.provinceCode ?? null, zip: addr.zip ?? null,
        country: addr.country ?? countryCode, countryCode,
      }),
    },
    inventoryLevels: async (args: PageArgs & { includeInactive?: boolean | null; query?: string | null }) => {
      if (!loc.active && !args.includeInactive) return paginate("InventoryLevel", [], () => "", args);
      const rows = await ctx.db.select({ level: inventoryLevels, variant: variants })
        .from(inventoryLevels)
        .innerJoin(variants, and(eq(variants.orgId, inventoryLevels.orgId), eq(variants.id, inventoryLevels.variantId)))
        .where(and(eq(inventoryLevels.orgId, ctx.orgId), eq(inventoryLevels.locationId, loc.id)))
        .orderBy(asc(variants.legacyId));
      const expr = parseSearchQuery(args.query);
      const visible = rows.filter(({ level, variant }) => matchesLevel(expr, level, variant));
      return paginate("InventoryLevel", visible, (r) => `${r.level.locationId}:${r.variant.legacyId}`, args, (r) =>
        inventoryLevelNode(ctx, r.level, r.variant, loc),
      );
    },
  };
}

function matchesLevel(expr: ReturnType<typeof parseSearchQuery>, level: InventoryLevelRow, variant: VariantRow) {
  return evalSearch(expr, level, (row, field, op, value) => {
    switch (field) {
      case "id": {
        if (!value.startsWith("gid://")) return matchId(derivedLegacyId(row.locationId), row.locationId, value, "InventoryLevel", op);
        const key = parseInventoryLevelGid(value);
        return op === "=" && key?.locationId === row.locationId && key.itemLegacyId === variant.legacyId;
      }
      case "inventory_item_id": return matchId(variant.legacyId, variant.id, value, "InventoryItem", op);
      case "created_at": return matchDate(row.createdAt, op, value);
      case "updated_at": return matchDate(row.updatedAt, op, value);
      default: return false;
    }
  }, (_, value, prefix) => matchText(variant.sku, value, prefix));
}

export function inventoryLevelNode(ctx: AdminGraphqlCtx, level: InventoryLevelRow, variant: VariantRow, loc: LocationRow) {
  const alert = () => deactivationAlert(ctx, level);
  return {
    __typename: "InventoryLevel",
    id: inventoryLevelGid(level.locationId, variant.legacyId),
    createdAt: iso(level.createdAt),
    updatedAt: iso(level.updatedAt),
    isActive: loc.active,
    canDeactivate: async () => (await alert()) === null,
    deactivationAlert: alert,
    location: () => locationNode(ctx, loc),
    item: () => inventoryItemNode(ctx, variant),
    quantities: ({ names }: { names: string[] }) =>
      names.map((name) => {
        const k = name.toLowerCase();
        const quantity = levelQuantity(level, k);
        return {
          __typename: "InventoryQuantity",
          id: adminGid("InventoryQuantity", derivedLegacyId(`${level.locationId}:${variant.id}:${k}`)),
          name: k,
          quantity,
          updatedAt: iso(level.updatedAt),
        };
      }),
  };
}

function loadVariantInventoryLevels(ctx: AdminGraphqlCtx, variantId: string): Promise<{ level: InventoryLevelRow; loc: LocationRow }[]> {
  return batched<{ level: InventoryLevelRow; loc: LocationRow }[]>(ctx, "variant-inv-levels", variantId, async (variantIds) => {
    const [rows, locMap] = await Promise.all([
      ctx.db.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, ctx.orgId), inArray(inventoryLevels.variantId, variantIds))),
      loadLocationMap(ctx),
    ]);
    const grouped = new Map<string, { level: InventoryLevelRow; loc: LocationRow }[]>();
    for (const level of rows) {
      const loc = locMap.get(level.locationId);
      if (!loc) continue;
      let list = grouped.get(level.variantId);
      if (!list) grouped.set(level.variantId, (list = []));
      list.push({ level, loc });
    }
    for (const list of grouped.values()) {
      list.sort((a, b) => Number(b.loc.isDefault) - Number(a.loc.isDefault) || a.loc.id.localeCompare(b.loc.id));
    }
    return grouped;
  }).then((rows) => rows ?? []);
}

export function inventoryItemNode(ctx: AdminGraphqlCtx, v: VariantRow) {
  const loadProduct = () => loadProductById(ctx, v.productId);
  const loadLevels = async (includeInactive?: boolean | null) => {
    const rows = await loadVariantInventoryLevels(ctx, v.id);
    return includeInactive ? rows : rows.filter(({ loc }) => loc.active);
  };
  return {
    __typename: "InventoryItem",
    id: adminGid("InventoryItem", v.legacyId),
    legacyResourceId: String(v.legacyId),
    sku: v.sku,
    tracked: v.inventoryTracked,
    requiresShipping: v.requiresShipping,
    createdAt: iso(v.createdAt),
    updatedAt: iso(v.updatedAt),
    trackedEditable: { locked: false, reason: null },
    inventoryHistoryUrl: () => {
      const origin = process.env.ARCHWAY_ADMIN_ORIGIN;
      const parsed = origin && URL.parse(origin);
      return parsed && parsed.protocol === "https:" && parsed.origin === origin
        ? new URL(`/inventory/items/${v.id}`, parsed).href : null;
    },
    duplicateSkuCount: async () => {
      if (!v.sku) return 0;
      const duplicates = await once(ctx, "duplicate-sku-counts", async () => {
        const rows = await ctx.db.select({ sku: variants.sku, count: sql<number>`(count(*) - 1)::int` })
          .from(variants).where(and(eq(variants.orgId, ctx.orgId), sql`${variants.sku} is not null`))
          .groupBy(variants.sku).having(sql`count(*) > 1`);
        return new Map(rows.map(row => [row.sku, row.count]));
      });
      return duplicates.get(v.sku) ?? 0;
    },
    measurement: {
      __typename: "InventoryItemMeasurement",
      id: adminGid("InventoryItemMeasurement", v.legacyId),
      weight: v.weightGrams != null ? { value: v.weightGrams, unit: "GRAMS" } : null,
    },
    countryCodeOfOrigin: v.countryOfOrigin?.trim() ?? null,
    harmonizedSystemCode: v.hsCode,
    provinceCodeOfOrigin: v.provinceOfOrigin,
    countryHarmonizedSystemCodes: (args: PageArgs) => {
      const rows = Object.keys(v.countryHsCodes).sort().map(countryCode => ({
        countryCode, harmonizedSystemCode: v.countryHsCodes[countryCode],
      }));
      return paginate("CountryHarmonizedSystemCode", rows, row => row.countryCode, args);
    },
    unitCost: v.costMinor == null ? null : money(v.costMinor, v.currency.trim()),
    locationsCount: async () => countResult((await loadLevels()).length, {}),
    variants: async (args: PageArgs) => {
      const product = await loadProduct();
      return product ? paginate("ProductVariant", [v], row => String(row.legacyId), args, row => variantNode(ctx, row, product)) : null;
    },
    inventoryLevels: async (args: PageArgs & { includeInactive?: boolean | null; query?: string | null }) => {
      const rows = await loadLevels(args.includeInactive);
      const expr = parseSearchQuery(args.query);
      const visible = rows.filter(({ level }) => matchesLevel(expr, level, v));
      return paginate("InventoryLevel", visible, (r) => `${r.level.locationId}:${v.legacyId}`, args, (r) =>
        inventoryLevelNode(ctx, r.level, v, r.loc),
      );
    },
    inventoryLevel: async ({ locationId, includeInactive }: { locationId: string; includeInactive?: boolean | null }) => {
      const loc = await findLocationByGid(ctx, locationId);
      if (!loc || (!includeInactive && !loc.active)) return null;
      const rows = await loadVariantInventoryLevels(ctx, v.id);
      const match = rows.find((r) => r.level.locationId === loc.id);
      return match ? inventoryLevelNode(ctx, match.level, v, loc) : null;
    },
  };
}

// ---- Products & Variants & Collections ------------------------------------------------------

export async function loadProductById(ctx: AdminGraphqlCtx, id: string): Promise<ProductRow | null> {
  return (await batched<ProductRow>(ctx, "product", id, async (ids) => {
    const rows = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.id, ids)));
    return new Map(rows.map((r) => [r.id, r]));
  })) ?? null;
}

function loadVariantById(ctx: AdminGraphqlCtx, id: string): Promise<VariantRow | null> {
  return batched<VariantRow>(ctx, "variant", id, async (ids) => {
    const rows = await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, ids)));
    return new Map(rows.map((r) => [r.id, r]));
  }).then((row) => row ?? null);
}

function loadMediaById(ctx: AdminGraphqlCtx, id: string): Promise<MediaRow | null> {
  return batched<MediaRow>(ctx, "media-by-id", id, async (ids) => {
    const rows = await ctx.db.select().from(media).where(and(eq(media.orgId, ctx.orgId), inArray(media.id, ids)));
    return new Map(rows.map((r) => [r.id, r]));
  }).then((row) => row ?? null);
}

function loadProductVariants(ctx: AdminGraphqlCtx, productId: string): Promise<VariantRow[]> {
  return batched<VariantRow[]>(ctx, "product-variants", productId, async (ids) => {
    const rows = await ctx.db.select().from(variants)
      .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.productId, ids)))
      .orderBy(asc(variants.position));
    return Map.groupBy(rows, (r) => r.productId);
  }).then((rows) => rows ?? []);
}

function loadProductMedia(ctx: AdminGraphqlCtx, productId: string): Promise<MediaRow[]> {
  return batched<MediaRow[]>(ctx, "product-media", productId, async (ids) => {
    const rows = await ctx.db.select().from(media)
      .where(and(eq(media.orgId, ctx.orgId), inArray(media.productId, ids)))
      .orderBy(asc(media.position));
    return Map.groupBy(rows, (r) => r.productId ?? "");
  }).then((rows) => rows ?? []);
}

type ProductOptionEntry = {
  option: typeof productOptions.$inferSelect;
  values: { id: string; legacyId: bigint; optionId: string; name: string; hasVariants: boolean }[];
};

function loadProductOptions(ctx: AdminGraphqlCtx, productId: string): Promise<ProductOptionEntry[]> {
  return batched<ProductOptionEntry[]>(ctx, "product-options", productId, async (ids) => {
    const opts = await ctx.db.select().from(productOptions)
      .where(and(eq(productOptions.orgId, ctx.orgId), inArray(productOptions.productId, ids)))
      .orderBy(asc(productOptions.position));
    if (!opts.length) return new Map();
    const vals = await ctx.db.select({
      id: productOptionValues.id, legacyId: productOptionValues.legacyId,
      optionId: productOptionValues.optionId, name: productOptionValues.name,
      hasVariants: sql<boolean>`exists (
        select 1 from ${variantOptionValues}
        where ${variantOptionValues.orgId} = ${ctx.orgId}
          and ${variantOptionValues.optionValueId} = ${productOptionValues.id}
      )`,
    }).from(productOptionValues)
      .where(and(eq(productOptionValues.orgId, ctx.orgId), inArray(productOptionValues.optionId, opts.map((o) => o.id))))
      .orderBy(asc(productOptionValues.position));
    const valsByOption = Map.groupBy(vals, (v) => v.optionId);
    const entriesByProduct = new Map<string, ProductOptionEntry[]>();
    for (const option of opts) {
      let list = entriesByProduct.get(option.productId);
      if (!list) entriesByProduct.set(option.productId, (list = []));
      list.push({ option, values: valsByOption.get(option.id) ?? [] });
    }
    return entriesByProduct;
  }).then((rows) => rows ?? []);
}

function loadProductCollections(ctx: AdminGraphqlCtx, productId: string): Promise<CollectionRow[]> {
  return batched<CollectionRow[]>(ctx, "product-collections", productId, async (ids) => {
    const rows = await ctx.db.select({ productId: collectionProducts.productId, collection: collections })
      .from(collectionProducts)
      .innerJoin(collections, and(eq(collections.orgId, collectionProducts.orgId), eq(collections.id, collectionProducts.collectionId)))
      .where(and(eq(collectionProducts.orgId, ctx.orgId), inArray(collectionProducts.productId, ids)))
      .orderBy(asc(collections.legacyId));
    const grouped = new Map<string, CollectionRow[]>();
    for (const row of rows) {
      let list = grouped.get(row.productId);
      if (!list) grouped.set(row.productId, (list = []));
      list.push(row.collection);
    }
    return grouped;
  }).then((rows) => rows ?? []);
}

type SelectedOptionRow = { variantId: string; name: string; value: string; optionValueLegacyId: bigint; pos: number };

function loadVariantSelectedOptions(ctx: AdminGraphqlCtx, variantId: string): Promise<SelectedOptionRow[]> {
  return batched<SelectedOptionRow[]>(ctx, "variant-selected-options", variantId, async (ids) => {
    const rows = await ctx.db.select({
      variantId: variantOptionValues.variantId,
      name: productOptions.name,
      value: productOptionValues.name,
      optionValueLegacyId: productOptionValues.legacyId,
      pos: productOptions.position,
    })
      .from(variantOptionValues)
      .innerJoin(productOptions, and(eq(productOptions.orgId, variantOptionValues.orgId), eq(productOptions.id, variantOptionValues.optionId)))
      .innerJoin(productOptionValues, and(eq(productOptionValues.orgId, variantOptionValues.orgId), eq(productOptionValues.id, variantOptionValues.optionValueId)))
      .where(and(eq(variantOptionValues.orgId, ctx.orgId), inArray(variantOptionValues.variantId, ids)))
      .orderBy(asc(productOptions.position));
    return Map.groupBy(rows, (r) => r.variantId);
  }).then((rows) => rows ?? []);
}

function loadVariantInventoryTotal(ctx: AdminGraphqlCtx, variantId: string): Promise<number> {
  return batched<number>(ctx, "variant-inv-total", variantId, async (ids) => {
    const rows = await ctx.db.select({
      variantId: inventoryLevels.variantId,
      available: sql<number>`coalesce(sum(${inventoryLevels.onHand} - ${inventoryLevels.committed} - ${inventoryLevels.reserved}), 0)::int`,
    })
      .from(inventoryLevels)
      .where(and(eq(inventoryLevels.orgId, ctx.orgId), inArray(inventoryLevels.variantId, ids)))
      .groupBy(inventoryLevels.variantId);
    return new Map(rows.map((r) => [r.variantId, r.available]));
  }).then((qty) => qty ?? 0);
}

async function loadVariantInventoryTotals(ctx: AdminGraphqlCtx, variantIds: string[]): Promise<Map<string, number>> {
  if (!variantIds.length) return new Map();
  const entries = await Promise.all(variantIds.map(async (id) => [id, await loadVariantInventoryTotal(ctx, id)] as const));
  return new Map(entries);
}

export function variantNode(ctx: AdminGraphqlCtx, v: VariantRow, product: ProductRow, preloadedQty?: number) {
  const getQty = async () => preloadedQty !== undefined ? preloadedQty : loadVariantInventoryTotal(ctx, v.id);
  const getMediaRow = async () => (v.mediaId ? loadMediaById(ctx, v.mediaId) : null);
  return {
    __typename: "ProductVariant",
    contextualPricing: variantPricing(ctx, product, v),
    ...planGroupFields(ctx, product.id, v.id),
    barcodes: (args: PageArgs) => paginate("ProductVariantBarcode", v.barcode ? [v.barcode] : [], () => String(v.legacyId), args, (value) => ({ value })),
    ...merchantMetafields(ctx, "PRODUCTVARIANT", v.id),
    defaultCursor: encodeAdminCursor("ProductVariant", String(v.legacyId)),
    translations: catalogTranslations(ctx, adminGid("ProductVariant", v.legacyId)),
    sellableOnlineQuantity: async () => (await onlineStock(ctx, v.id))?.sellable ?? 0,
    requiresComponents: async () => (await onlineStock(ctx, v.id))?.requiresComponents ?? false,
    productParents: (args: SearchPageArgs) => productPage(ctx, args, (row) => productNode(ctx, row), parentProductScope(product.id, v.id)),
    id: adminGid("ProductVariant", v.legacyId),
    legacyResourceId: String(v.legacyId),
    title: v.title,
    displayName: v.title === "Default Title" ? product.title : `${product.title} - ${v.title}`,
    sku: v.sku,
    barcode: v.barcode,
    price: decimal(v.priceMinor, v.currency.trim()),
    compareAtPrice: v.compareAtMinor != null ? decimal(v.compareAtMinor, v.currency.trim()) : null,
    position: v.position,
    taxable: v.taxable,
    inventoryPolicy: v.inventoryPolicy.toUpperCase(),
    inventoryQuantity: getQty,
    availableForSale: async () => v.inventoryPolicy === "continue" || !v.inventoryTracked || ((await onlineStock(ctx, v.id))?.sellable ?? 0) > 0,
    selectedOptions: async () => {
      const rows = await loadVariantSelectedOptions(ctx, v.id);
      return rows.map((r) => ({
        name: r.name,
        value: r.value,
        optionValue: {
          __typename: "ProductOptionValue",
          id: adminGid("ProductOptionValue", r.optionValueLegacyId),
          name: r.value,
          hasVariants: true,
        },
      }));
    },
    inventoryItem: () => inventoryItemNode(ctx, v),
    image: async () => {
      const m = await getMediaRow();
      return m ? stillObject(m, product.createdAt) : null;
    },
    media: async (args: PageArgs) => {
      const m = await getMediaRow();
      return paginate("Media", m ? [m] : [], (row) => String(row.legacyId), args, (row) => mediaNode(row, product.createdAt));
    },
    product: () => productNode(ctx, product),
    createdAt: iso(product.createdAt),
    updatedAt: iso(product.updatedAt),
  };
}

export function productNode(ctx: AdminGraphqlCtx, p: ProductRow) {
  const loadVariants = () => loadProductVariants(ctx, p.id);
  const loadMedia = () => loadProductMedia(ctx, p.id);

  return {
    __typename: "Product",
    category: () => p.categoryId ? taxonomyCategoryById(ctx, p.categoryId) : null,
    contextualPricing: productPricing(ctx, p, () => listingVariants(ctx, p.id)),
    ...publishableFields(ctx, "product", p.id),
    ...planGroupFields(ctx, p.id),
    ...merchantMetafields(ctx, "PRODUCT", p.id),
    defaultCursor: encodeAdminCursor("Product", String(p.legacyId)),
    translations: catalogTranslations(ctx, adminGid("Product", p.legacyId)),
    productParents: (args: SearchPageArgs) => productPage(ctx, args, (row) => productNode(ctx, row), parentProductScope(p.id)),
    hasVariantsThatRequiresComponents: async () => {
      const stock = await Promise.all((await loadVariants()).map((v) => onlineStock(ctx, v.id)));
      return stock.some((item) => item?.requiresComponents);
    },
    hasOutOfStockVariants: async () => {
      const tracked = (await loadVariants()).filter((v) => v.inventoryTracked);
      const stock = await Promise.all(tracked.map((v) => onlineStock(ctx, v.id)));
      return stock.some((item) => item && item.sellable <= 0);
    },
    mediaCount: async () => ({ count: (await loadMedia()).length, precision: "EXACT" }),
    inCollection: ({ id }: { id: string }) => catalogMembership(ctx, p.id, "Collection", id),
    combinedListingRole: () => combinedListingRole(ctx, p),
    compareAtPriceRange: async () => {
      const priced = (await listingVariants(ctx, p.id)).filter((v) => v.compareAtMinor != null);
      if (!priced.length) return null;
      const currency = priced[0].currency.trim();
      const values = priced.map((v) => v.compareAtMinor!);
      return {
        minVariantCompareAtPrice: money(values.reduce((a, b) => a < b ? a : b), currency),
        maxVariantCompareAtPrice: money(values.reduce((a, b) => a > b ? a : b), currency),
      };
    },
    id: adminGid("Product", p.legacyId),
    legacyResourceId: String(p.legacyId),
    handle: p.handle,
    title: p.title,
    description: ({ truncateAt }: { truncateAt?: number | null }) => truncate(p.description, truncateAt),
    descriptionHtml: p.descriptionHtml,
    vendor: p.vendor,
    productType: p.productType,
    tags: p.tags,
    status: p.status.toUpperCase(),
    isGiftCard: p.isGiftCard,
    createdAt: iso(p.createdAt),
    updatedAt: iso(p.updatedAt),
    publishedAt: p.publishedAt ? iso(p.publishedAt) : null,
    seo: { title: p.seoTitle ?? null, description: p.seoDescription ?? null },
    options: async ({ first }: { first?: number | null }) => {
      const entries = await loadProductOptions(ctx, p.id);
      const sliced = first != null ? entries.slice(0, Math.max(0, first)) : entries;
      return sliced.map(({ option: o, values: ovs }, index) => ({
        __typename: "ProductOption",
        id: adminGid("ProductOption", o.legacyId),
        name: o.name,
        position: index + 1,
        values: ovs.map((v) => v.name),
        optionValues: ovs.map((v) => ({
          __typename: "ProductOptionValue",
          id: adminGid("ProductOptionValue", v.legacyId),
          name: v.name,
          hasVariants: v.hasVariants,
        })),
      }));
    },
    variants: async (args: PageArgs & { sortKey?: string | null }) => {
      const vs = [...await loadVariants()];
      let totals: Map<string, number> | undefined;
      if (args.sortKey === "TITLE" || args.sortKey === "FULL_TITLE" || args.sortKey === "NAME") vs.sort((a, b) => a.title.localeCompare(b.title));
      else if (args.sortKey === "SKU") vs.sort((a, b) => (a.sku ?? "").localeCompare(b.sku ?? ""));
      else if (args.sortKey === "ID") vs.sort((a, b) => (a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0));
      else if (args.sortKey === "INVENTORY_QUANTITY" || args.sortKey === "INVENTORY_LEVELS_AVAILABLE") {
        totals = await loadVariantInventoryTotals(ctx, vs.map((v) => v.id));
        vs.sort((a, b) => (totals!.get(a.id) ?? 0) - (totals!.get(b.id) ?? 0));
      }
      return paginate("ProductVariant", vs, (v) => String(v.legacyId), args, (v) => variantNode(ctx, v, p, totals ? (totals.get(v.id) ?? 0) : undefined));
    },
    variantsCount: async () => ({ count: (await loadVariants()).length, precision: "EXACT" }),
    media: async (args: PageArgs & { sortKey?: string | null; query?: string | null }) => {
      let rows = [...await loadMedia()];
      const expr = parseSearchQuery(args.query);
      if (expr) {
        rows = rows.filter((m) => evalSearch(
          expr,
          m,
          (item, field, op, value, prefix) => {
            if (field === "media_type") return matchText(MEDIA_CONTENT_TYPE[item.kind], value, prefix, true);
            if (field === "status") return matchText("ready", value, prefix, true);
            if (field === "id") return matchId(item.legacyId, item.id, value, MEDIA_TYPENAME[item.kind], op);
            return false;
          },
          (item, value, prefix) => matchText(item.alt, value, prefix) || matchText(item.url, value, prefix),
        ));
      }
      if (args.sortKey === "ID") rows.sort((a, b) => (a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0));
      return paginate("Media", rows, (m) => String(m.legacyId), args, (m) => mediaNode(m, p.createdAt));
    },
    featuredMedia: async () => {
      const rows = await loadMedia();
      return rows[0] ? mediaNode(rows[0], p.createdAt) : null;
    },
    collections: async (args: PageArgs & { sortKey?: string | null; query?: string | null }) => {
      const rows = await loadProductCollections(ctx, p.id);
      const filtered = filterAndSortCollections(rows, args.query, args.sortKey);
      return paginate("Collection", filtered, (c) => String(c.legacyId), args, (c) => collectionNode(ctx, c));
    },
    totalInventory: async () => {
      const vs = await loadVariants();
      const totals = await loadVariantInventoryTotals(ctx, vs.map((v) => v.id));
      let sum = 0;
      for (const q of totals.values()) sum += q;
      return sum;
    },
    hasOnlyDefaultVariant: async () => {
      const vs = await loadVariants();
      return vs.length === 1 && vs[0].title === "Default Title";
    },
    tracksInventory: async () => (await loadVariants()).some((v) => v.inventoryTracked),
    priceRangeV2: async () => {
      const vs = await listingVariants(ctx, p.id);
      const currency = vs[0]?.currency.trim() ?? await shopCurrency(ctx);
      if (!vs.length) return { minVariantPrice: money(0n, currency), maxVariantPrice: money(0n, currency) };
      let min = vs[0].priceMinor;
      let max = vs[0].priceMinor;
      for (const v of vs) {
        if (v.priceMinor < min) min = v.priceMinor;
        if (v.priceMinor > max) max = v.priceMinor;
      }
      return { minVariantPrice: money(min, currency), maxVariantPrice: money(max, currency) };
    },
  };
}

const COLLECTION_SORT_ORDER: Record<CollectionRow["sortOrder"], string> = {
  manual: "MANUAL",
  best_selling: "BEST_SELLING",
  title: "ALPHA_ASC",
  price: "PRICE_ASC",
  created: "CREATED_DESC",
};

export function collectionNode(ctx: AdminGraphqlCtx, c: CollectionRow) {
  const loadMembers = () => once(ctx, `collection-products:${c.id}`, async () => {
    const rows = await ctx.db.select({ product: products, position: collectionProducts.position })
      .from(collectionProducts)
      .innerJoin(products, and(eq(products.orgId, collectionProducts.orgId), eq(products.id, collectionProducts.productId)))
      .where(and(eq(collectionProducts.orgId, ctx.orgId), eq(collectionProducts.collectionId, c.id)))
      .orderBy(asc(collectionProducts.position), asc(products.legacyId));
    return rows.map((r) => r.product);
  });

  return {
    __typename: "Collection",
    ...publishableFields(ctx, "collection", c.id),
    ...merchantMetafields(ctx, "COLLECTION", c.id),
    translations: catalogTranslations(ctx, adminGid("Collection", c.legacyId)),
    createdAt: iso(c.createdAt),
    hasProduct: ({ id }: { id: string }) => catalogMembership(ctx, c.id, "Product", id),
    id: adminGid("Collection", c.legacyId),
    legacyResourceId: String(c.legacyId),
    handle: c.handle,
    title: c.title,
    description: ({ truncateAt }: { truncateAt?: number | null }) => truncate(c.description, truncateAt),
    descriptionHtml: c.descriptionHtml,
    sortOrder: COLLECTION_SORT_ORDER[c.sortOrder] ?? "MANUAL",
    updatedAt: iso(c.updatedAt),
    image: c.imageUrl
      ? {
        id: c.imageLegacyId != null ? adminGid("CollectionImage", c.imageLegacyId) : null,
        url: c.imageUrl,
        originalSrc: c.imageUrl,
        src: c.imageUrl,
        altText: c.imageAlt,
        width: c.imageWidth,
        height: c.imageHeight,
        createdAt: iso(c.createdAt),
      }
      : null,
    seo: { title: c.seoTitle ?? null, description: c.seoDescription ?? null },
    ruleSet: c.ruleSet
      ? {
        appliedDisjunctively: c.ruleSet.appliedDisjunctively,
        rules: c.ruleSet.rules.map((r) => ({
          column: r.column.toUpperCase(),
          relation: r.relation.toUpperCase(),
          condition: r.condition,
        })),
      }
      : null,
    products: async (args: PageArgs & { sortKey?: string | null }) => {
      const list = [...await loadMembers()];
      if (args.sortKey === "TITLE") list.sort((a, b) => a.title.localeCompare(b.title));
      else if (args.sortKey === "CREATED") list.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      else if (args.sortKey === "ID") list.sort((a, b) => (a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0));
      return paginate("Product", list, (p) => String(p.legacyId), args, (p) => productNode(ctx, p));
    },
    productsCount: async () => ({ count: (await loadMembers()).length, precision: "EXACT" }),
  };
}

function filterAndSortCollections(rows: CollectionRow[], query?: string | null, sortKey?: string | null): CollectionRow[] {
  const expr = parseSearchQuery(query);
  const filtered = expr
    ? rows.filter((c) => evalSearch(
      expr,
      c,
      (item, field, op, value, prefix) => {
        if (field === "title") return matchText(item.title, value, prefix);
        if (field === "handle") return matchText(item.handle, value, prefix, true);
        if (field === "id") return matchId(item.legacyId, item.id, value, "Collection", op);
        if (field === "collection_type") return matchText(item.ruleSet ? "smart" : "custom", value, prefix, true);
        if (field === "updated_at") return matchDate(item.updatedAt, op, value);
        return false;
      },
      (item, value, prefix) => matchText(item.title, value, prefix) || matchText(item.handle, value, prefix),
    ))
    : [...rows];
  if (sortKey === "TITLE") filtered.sort((a, b) => a.title.localeCompare(b.title));
  else if (sortKey === "UPDATED_AT") filtered.sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime());
  else filtered.sort((a, b) => (a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0));
  return filtered;
}

// ---- Orders, Transactions, Fulfillments, Refunds --------------------------------------------

const TX_KIND: Record<TransactionRow["kind"], string> = {
  authorization: "AUTHORIZATION",
  capture: "CAPTURE",
  sale: "SALE",
  void: "VOID",
  refund: "REFUND",
  dispute: "SALE",
  manual: "SALE",
};

const TX_STATUS: Record<TransactionRow["status"], string> = {
  pending: "PENDING",
  succeeded: "SUCCESS",
  failed: "FAILURE",
};

const FULFILLMENT_DISPLAY_FROM_SHIPMENT: Record<string, string> = {
  label_printed: "LABEL_PRINTED",
  label_purchased: "LABEL_PURCHASED",
  attempted_delivery: "ATTEMPTED_DELIVERY",
  ready_for_pickup: "READY_FOR_PICKUP",
  confirmed: "CONFIRMED",
  in_transit: "IN_TRANSIT",
  out_for_delivery: "OUT_FOR_DELIVERY",
  delivered: "DELIVERED",
  failure: "FAILURE",
};

const CANCEL_REASONS = new Set(["CUSTOMER", "DECLINED", "FRAUD", "INVENTORY", "STAFF", "OTHER"]);

function lineItemNode(ctx: AdminGraphqlCtx, order: OrderRow, state: LineState, m: OrderMoney, shopPrice?: ShopLineMoney) {
  const { line: l, ordered } = state;
  const { unitMinor: unit, discountMinor: listedDiscount } = linePrice(order, l);
  const originalTotal = unit * BigInt(ordered);
  // Its price after its discount is Shopify's only when the line holds its own discount; else it is m1/v1's, the stored line less the stored
  // discount: a discount spread over the lines is no line's own, and the tax inside the price would not make that figure right.
  const own = order.source === null || unit === l.unitPriceMinor || ownLineDiscounts(order);
  const discountMinor = own ? listedDiscount : spreadLineDiscount(order, l);
  const discountedTotal = positiveMinor(subtractMinor(own ? originalTotal : multiplyMinor(l.unitPriceMinor, BigInt(ordered)), discountMinor));
  const discountedUnit = ordered > 0 ? discountedTotal / BigInt(ordered) : unit;
  const priced = order.source !== null || unit === l.unitPriceMinor ? l : { ...l, unitPriceMinor: unit };
  const shownNet = shopPrice ? placedLineNet(priced) : discountedTotal;
  const name = l.variantTitle && l.variantTitle !== "Default Title" ? `${l.productTitle} - ${l.variantTitle}` : l.productTitle;
  const groupId = orderLineGroupId(l);
  const variantId = l.variantId;
  const loadVariant = () => variantId === null ? Promise.resolve(null) : loadVariantById(ctx, variantId);
  return {
    __typename: "LineItem",
    id: adminGid("LineItem", l.id),
    name,
    title: l.productTitle,
    variantTitle: l.variantTitle,
    sku: l.sku,
    quantity: l.quantity,
    currentQuantity: state.currentQuantity,
    unfulfilledQuantity: order.status === "cancelled" ? 0 : state.remaining,
    nonFulfillableQuantity: order.status === "cancelled" ? Math.max(0, state.ordered - state.fulfilled) : state.nonFulfillableQuantity,
    refundableQuantity: state.refundableQuantity,
    requiresShipping: l.requiresShipping,
    taxable: true,
    product: async () => (l.productId ? loadProductById(ctx, l.productId).then((p) => (p ? productNode(ctx, p) : null)) : null),
    variant: async () => {
      const v = await loadVariant();
      if (!v) return null;
      const p = await loadProductById(ctx, v.productId);
      return p ? variantNode(ctx, v, p) : null;
    },
    lineItemGroup: groupId === null ? null : {
      __typename: "LineItemGroup",
      id: groupId,
      title: l.productTitle,
      quantity: l.quantity,
      productId: async () => {
        const p = l.productId ? await loadProductById(ctx, l.productId) : null;
        return p ? adminGid("Product", p.legacyId) : null;
      },
      variantId: async () => {
        const v = await loadVariant();
        return v ? adminGid("ProductVariant", v.legacyId) : null;
      },
      variantSku: l.sku,
      customAttributes: l.attributes ?? [],
    },
    originalUnitPriceSet: m(unit, shopPrice?.unit),
    originalTotalSet: m(shopPrice ? multiplyMinor(unit, BigInt(l.quantity)) : originalTotal, shopPrice?.total),
    discountedUnitPriceSet: m(shopPrice ? placedLineNetUnit(priced) : discountedUnit, shopPrice?.netUnit),
    discountedTotalSet: m(shownNet, shopPrice?.net),
    totalDiscountSet: m(discountMinor, shopPrice?.discount),
    customAttributes: l.attributes ?? [],
  };
}

export function matchesAuthorization(t: TransactionRow, o: OrderRow) {
  return t.kind === "authorization" && t.status === "succeeded" && t.orderId === o.id &&
    !!o.providerPaymentId && !!o.providerAccountId && !!o.merchantAccountId && o.captureMethod !== "automatic" &&
    t.providerPaymentId === o.providerPaymentId && t.providerAccountId === o.providerAccountId &&
    t.merchantAccountId === o.merchantAccountId && t.provider === o.paymentProvider &&
    t.amountMinor === o.authorizedMinor && t.currency === o.currency;
}

// The order owns one authorization. A pending provider operation stops a second capture,
// but the original amount remains unsettled until the gateway confirms the outcome.
export function authorizationView(ctx: AdminGraphqlCtx, o: OrderRow) {
  return once(ctx, `order-authorization:${o.id}`, async () => {
    const now = new Date();
    if (o.financialStatus !== "authorized" || o.status === "cancelled" || o.capturedMinor || o.refundedMinor ||
        !o.providerAccountId || !o.merchantAccountId || !o.paymentProvider) return null;
    const parent = (await loadOrderTransactions(ctx, o)).find(t => matchesAuthorization(t, o));
    if (!parent) return null;
    const op = providerOperations;
    const [pending] = await ctx.db.select({ key: op.operationKey }).from(op).where(and(
      eq(op.orgId, ctx.orgId), eq(op.paymentProvider, o.paymentProvider),
      eq(op.providerAccountId, o.providerAccountId), eq(op.merchantAccountId, o.merchantAccountId),
      like(op.operationKey, `order:${o.id}:%`), inArray(op.state, ["sent", "unknown"]),
    )).limit(1);
    const resolvable = !pending && !cancelReservation(o, now);
    let eligible = resolvable && !!o.authorizationExpiresAt && o.authorizationExpiresAt > now && (!o.holdReason || !!o.holdResolution);
    if (eligible) {
      const [hold] = await ctx.db.select({ id: fulfillmentHolds.id }).from(fulfillmentHolds).where(and(
        eq(fulfillmentHolds.orgId, ctx.orgId), eq(fulfillmentHolds.orderId, o.id), isNull(fulfillmentHolds.releasedAt),
        o.landedCostMode === "ddp" ? ne(fulfillmentHolds.handle, "landed_cost:zonos") : undefined,
      )).limit(1);
      eligible = !hold && (await fraudGate(ctx.db, o)).status !== "active";
    }
    const capturableMinor = eligible ? await readCaptureBalance(ctx.db, o, now) : 0n;
    return { id: parent.id, resolvable, capturable: capturableMinor > 0n, capturableMinor, unsettled: eligible || !!pending };
  });
}

function transactionNode(ctx: AdminGraphqlCtx, t: TransactionRow, order: OrderRow, shopMinor?: bigint) {
  const authorization = matchesAuthorization(t, order);
  // A void releases the parent's authorization but moves no money. The ledger keeps the released amount.
  const amountSet = t.kind === "void" ? orderMoney(order)(0n) : orderMoney(order)(shopifyTransactionAmount(order, t), shopMinor);
  return {
    __typename: "OrderTransaction",
    id: adminGid("OrderTransaction", t.id),
    kind: TX_KIND[t.kind] ?? "SALE",
    status: TX_STATUS[t.status] ?? "SUCCESS",
    gateway: t.provider,
    formattedGateway: t.provider,
    amountSet,
    createdAt: iso(t.createdAt),
    processedAt: iso(t.createdAt),
    order: () => orderNode(ctx, order),
    parentTransaction: async (): Promise<unknown> => {
      if (t.kind !== "capture" && t.kind !== "void" && t.kind !== "refund") return null;
      const rows = await loadOrderTransactions(ctx, order);
      const matches = rows.filter(p => p.status === "succeeded" && p.provider === t.provider &&
        p.providerAccountId === t.providerAccountId && p.merchantAccountId === t.merchantAccountId &&
        (t.kind === "refund" ? p.kind === "capture" || p.kind === "sale" || p.kind === "manual" : p.kind === "authorization") &&
        (t.providerPaymentId ? p.providerPaymentId === t.providerPaymentId : t.giftCardId && p.giftCardId === t.giftCardId));
      if (matches.length !== 1) return null;
      return transactionNode(ctx, matches[0], order, shopPaymentMoney(order, rows).get(matches[0].id));
    },
    authorizationExpiresAt: authorization && order.authorizationExpiresAt ? iso(order.authorizationExpiresAt) : null,
    manualPaymentGateway: t.kind === "manual" || t.provider === "manual",
    manuallyCapturable: async () => authorization && !!(await authorizationView(ctx, order))?.capturable,
    multiCapturable: false,
    totalUnsettledSet: async () => authorization && (await authorizationView(ctx, order))?.unsettled ? amountSet : null,
    paymentId: t.providerPaymentId,
    test: () => {
      const accountId = t.providerAccountId;
      if (!accountId) return false;
      return once(ctx, `payment-account-test:${accountId}`, async () => {
        const [account] = await ctx.db.select({ live: paymentAccounts.live }).from(paymentAccounts)
          .where(and(eq(paymentAccounts.orgId, ctx.orgId), eq(paymentAccounts.id, accountId)));
        return account?.live === false;
      });
    },
  };
}

function fulfillmentNode(
  ctx: AdminGraphqlCtx,
  f: FulfillmentRow,
  order: OrderRow,
  indexOnOrder: number,
  fLines: { orderLineId: string; quantity: number }[],
  lineMap: Map<string, LineState>,
  shopPrices: Map<string, ShopLineMoney>,
  fulfillmentMoney: ReturnType<typeof shopFulfillmentMoney>,
) {
  const m = orderMoney(order);
  const displayStatus = f.shipmentStatus
    ? FULFILLMENT_DISPLAY_FROM_SHIPMENT[f.shipmentStatus] ?? "FULFILLED"
    : f.status === "cancelled" ? "CANCELED" : f.status === "failure" ? "FAILURE" : f.status === "success" ? "FULFILLED" : "SUBMITTED";
  const tracking = f.trackingCompany || f.trackingNumber || f.trackingUrl
    ? [{ company: f.trackingCompany, number: f.trackingNumber, url: f.trackingUrl }]
    : [];
  const projectLine = (l: (typeof fLines)[number]) => {
    const entry = lineMap.get(l.orderLineId);
    const unit = entry ? linePrice(order, entry.line).unitMinor : 0n;
    const total = unit * BigInt(l.quantity);
    const share = fulfillmentMoney.get(`${f.id}:${l.orderLineId}`);
    const originalTotalSet = m(total, share?.total);
    return {
      __typename: "FulfillmentLineItem",
      id: adminGid("FulfillmentLineItem", derivedLegacyId(`${f.id}:${l.orderLineId}`)),
      quantity: l.quantity,
      createdAt: iso(f.createdAt),
      originalTotalSet,
      discountedTotalSet: originalTotalSet,
      lineItem: entry ? lineItemNode(ctx, order, entry, m, shopPrices.get(entry.line.id)) : null,
    };
  };
  const totalQuantity = fLines.reduce((sum, l) => sum + l.quantity, 0);
  return {
    __typename: "Fulfillment",
    events: (args: PageArgs & { sortKey?: string | null }) => shipmentEvents(ctx, f.id, args),
    id: adminGid("Fulfillment", f.legacyId ?? f.id),
    legacyResourceId: f.legacyId != null ? String(f.legacyId) : derivedLegacyId(f.id),
    name: `${displayOrderName(order)}.${indexOnOrder + 1}`,
    status: f.status.toUpperCase(),
    displayStatus,
    createdAt: iso(f.createdAt),
    updatedAt: iso(f.updatedAt),
    trackingInfo: ({ first }: { first?: number | null }) => (first != null ? tracking.slice(0, Math.max(0, first)) : tracking),
    totalQuantity,
    order: () => orderNode(ctx, order),
    location: async () => {
      const loc = (await loadLocationMap(ctx)).get(f.locationId);
      return loc ? locationNode(ctx, loc) : null;
    },
    fulfillmentLineByOrderLine: (id: string) => {
      const line = fLines.find((line) => line.orderLineId === id);
      return line ? projectLine(line) : null;
    },
    fulfillmentLineItems: (args: PageArgs) => paginate("FulfillmentLineItem", fLines, (l) => `${f.id}:${l.orderLineId}`, args, projectLine),
  };
}

function refundNode(
  ctx: AdminGraphqlCtx,
  group: RefundGroup,
  returnId: string | undefined,
  order: OrderRow,
  parts: ReturnType<typeof refundParts>,
  lineMap: Map<string, LineState>,
  txRows: TransactionRow[],
  shopPrices: Map<string, ShopLineMoney>,
  shop: NonNullable<ReturnType<typeof marketRefundLedger>>["shop"] | undefined,
) {
  const r = group.anchor;
  const m = orderMoney(order);
  const allocation = shop?.refunds.get(group.key);
  const nodeLine = (orderLineId: string) => {
    const entry = lineMap.get(orderLineId);
    return entry ? lineItemNode(ctx, order, entry, m, shopPrices?.get(orderLineId)) : null;
  };
  return {
    __typename: "Refund",
    return: () => returnId ? linkedReturnNode(ctx, order, returnId) : null,
    id: adminGid("Refund", r.id),
    legacyResourceId: derivedLegacyId(r.id),
    note: r.reason,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.createdAt),
    totalRefundedSet: m(parts.amount, allocation?.total),
    order: () => orderNode(ctx, order),
    refundLineItems: (args: PageArgs) => paginate("RefundLineItem", parts.lines, (line) => line.key, args, (line) => {
      const money = allocation?.lines.get(line.key);
      return {
        __typename: "RefundLineItem", id: adminGid("RefundLineItem", derivedLegacyId(line.key)), quantity: line.quantity,
        restockType: line.restockType.toUpperCase(), subtotalSet: m(line.subtotal, money?.subtotal), totalTaxSet: m(line.tax, money?.tax),
        lineItem: nodeLine(line.orderLineId),
      };
    }),
    refundShippingLines: (args: PageArgs) => paginate("RefundShippingLine", parts.shipping.subtotal > 0n ? [parts.shipping] : [], () => r.id, args, (part) => ({
      __typename: "RefundShippingLine", id: adminGid("RefundShippingLine", r.id), createdAt: iso(r.createdAt),
      subtotalAmountSet: m(part.subtotal, allocation?.shipping.subtotal), taxAmountSet: m(part.tax, allocation?.shipping.tax),
      shippingLine: { id: adminGid("ShippingLine", derivedLegacyId(`shipping:${order.id}`)), title: (order.shippingMethod as { title?: string } | null)?.title ?? "Shipping" },
    })),
    orderAdjustments: (args: PageArgs) => paginate("OrderAdjustment", parts.adjustment.subtotal !== 0n || parts.adjustment.tax !== 0n
      || (allocation && (allocation.adjustment.subtotal !== 0n || allocation.adjustment.tax !== 0n)) ? [parts.adjustment] : [], () => r.id, args, (part) => ({
      __typename: "OrderAdjustment", id: adminGid("OrderAdjustment", r.id), createdAt: iso(r.createdAt), reason: "REFUND_DISCREPANCY",
      amountSet: m(negateMinor(part.subtotal), allocation ? negateMinor(allocation.adjustment.subtotal) : undefined),
      taxAmountSet: m(negateMinor(part.tax), allocation ? negateMinor(allocation.adjustment.tax) : undefined),
    })),
    transactions: (args: PageArgs) => {
      const matched = refundTransactions(group, txRows);
      return paginate("OrderTransaction", matched, (t) => t.id, args, (t) => transactionNode(ctx, t, order, shop?.transactions.get(t.id)));
    },
  };
}

export async function findOrderTransactionByGid(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "OrderTransaction");
  if (id?.kind !== "uuid") return null;
  const [row] = await ctx.db.select().from(paymentTransactions)
    .where(and(eq(paymentTransactions.orgId, ctx.orgId), eq(paymentTransactions.id, id.id)));
  return row ?? null;
}

export async function loadSettlementTransaction(ctx: AdminGraphqlCtx, order: OrderRow, eventId: string) {
  const rows = await loadOrderTransactions(ctx, order);
  const found = rows.find(t => t.providerEventId === eventId && t.status === "succeeded");
  return found && transactionNode(ctx, found, order, shopPaymentMoney(order, rows).get(found.id));
}

function orderReceipt(ctx: ReturnContext, order: OrderRow) {
  return ctx.returnReceipt?.row.orderId === order.id ? ctx.returnReceipt : undefined;
}

function loadOrderTransactions(ctx: AdminGraphqlCtx, order: OrderRow) {
  const receipt = orderReceipt(ctx, order);
  return receipt ? loadMoneyHistory(ctx, order, receipt).then(history => history.txRows) : allOrderTransactions(ctx, order);
}

function allOrderTransactions(ctx: AdminGraphqlCtx, order: OrderRow): Promise<TransactionRow[]> {
  return batched<TransactionRow[]>(ctx, "order-tx", order.id, async (orderIds) => {
    const rows = await ctx.db.select().from(paymentTransactions)
      .where(and(eq(paymentTransactions.orgId, ctx.orgId), inArray(paymentTransactions.orderId, orderIds)))
      .orderBy(asc(paymentTransactions.createdAt), asc(paymentTransactions.id));
    return Map.groupBy(rows, (r) => r.orderId);
  }).then((rows) => rows ?? []);
}

function loadOrderRefundList(ctx: AdminGraphqlCtx, orderId: string) {
  return batched<(typeof refunds.$inferSelect)[]>(ctx, "order-refunds-rows", orderId, async (orderIds) => {
    const rows = await ctx.db.select().from(refunds)
      .where(and(eq(refunds.orgId, ctx.orgId), inArray(refunds.orderId, orderIds)))
      .orderBy(asc(refunds.createdAt), asc(refunds.id));
    return Map.groupBy(rows, (r) => r.orderId);
  }).then((rows) => rows ?? []);
}

function loadOrderRefundLines(ctx: AdminGraphqlCtx, orderId: string) {
  return batched<(typeof refundLines.$inferSelect)[]>(ctx, "order-refund-lines", orderId, async (orderIds) => {
    const rows = await ctx.db.select().from(refundLines)
      .where(and(eq(refundLines.orgId, ctx.orgId), inArray(refundLines.orderId, orderIds)))
      .orderBy(asc(refundLines.orderLineId));
    return Map.groupBy(rows, (r) => r.orderId);
  }).then((rows) => rows ?? []);
}

function loadOrderRefundPlans(ctx: AdminGraphqlCtx, orderId: string) {
  return batched<{ requestId: string; result: Record<string, unknown> }[]>(ctx, "order-refund-plans", orderId, async (orderIds) => {
    const rows = await ctx.db.select({ orderId: refundPlans.orderId, requestId: refundPlans.requestId, result: refundPlans.result })
      .from(refundPlans)
      .where(and(eq(refundPlans.orgId, ctx.orgId), inArray(refundPlans.orderId, orderIds)));
    const grouped = new Map<string, { requestId: string; result: Record<string, unknown> }[]>();
    for (const r of rows) {
      let list = grouped.get(r.orderId);
      if (!list) grouped.set(r.orderId, (list = []));
      list.push({ requestId: r.requestId, result: r.result });
    }
    return grouped;
  }).then((rows) => rows ?? []);
}

type ReturnRefundEntry = { requestId: string; requestedMinor: bigint; lines: Record<string, string>; returnedQuantity: Map<string, number> };

function loadOrderReturnRefunds(
  ctx: AdminGraphqlCtx,
  orderId: string,
  rows: (typeof refunds.$inferSelect)[],
  plans: { requestId: string }[],
): Promise<{ links: Map<string, string>; allocations: ReturnRefundEntry[] }> {
  const ids = [...new Set([...plans.map((p) => p.requestId), ...rows.flatMap((r) => (r.baseRefundRequestId ? [r.baseRefundRequestId] : []))])];
  if (!ids.length) return Promise.resolve({ links: new Map(), allocations: [] });
  return batched<{ links: Map<string, string>; allocations: ReturnRefundEntry[] }>(ctx, "order-return-refunds", orderId, async (orderIds) => {
    const requests = await ctx.db.select({
      orderId: returns.orderId, id: govRequests.id, returnId: returns.id, params: govRequests.params, lines: govRequests.returnLineAmounts,
    }).from(govRequests)
      .innerJoin(returns, and(
        eq(returns.orgId, govRequests.orgId),
        inArray(returns.orderId, orderIds),
        sql`${returns.id}::text = ${govRequests.params} ->> 'returnId'`,
      ))
      .where(and(eq(govRequests.orgId, ctx.orgId), eq(govRequests.action, "cm.payment.refund")));
    const byOrder = new Map<string, { links: Map<string, string>; found: { id: string; returnId: string; requestedMinor: bigint; lines: Record<string, string> }[] }>();
    const returnIds: string[] = [];
    for (const r of requests) {
      let bucket = byOrder.get(r.orderId);
      if (!bucket) byOrder.set(r.orderId, (bucket = { links: new Map(), found: [] }));
      bucket.links.set(r.id, r.returnId);
      const params = r.params as { amountMinor?: unknown };
      if (typeof params.amountMinor === "number" && r.lines && Object.keys(r.lines).length) {
        bucket.found.push({ id: r.id, returnId: r.returnId, requestedMinor: BigInt(params.amountMinor), lines: r.lines });
        returnIds.push(r.returnId);
      }
    }
    const returned = returnIds.length
      ? await ctx.db.select({ returnId: returnLines.returnId, orderLineId: returnLines.orderLineId, quantity: returnLines.quantity })
        .from(returnLines)
        .where(and(eq(returnLines.orgId, ctx.orgId), inArray(returnLines.orderId, orderIds), inArray(returnLines.returnId, [...new Set(returnIds)])))
      : [];
    const returnedByReturn = Map.groupBy(returned, (l) => l.returnId);
    const out = new Map<string, { links: Map<string, string>; allocations: ReturnRefundEntry[] }>();
    for (const [oid, bucket] of byOrder) {
      const allocations = bucket.found.map((f) => {
        const returnedQuantity = new Map<string, number>();
        for (const l of returnedByReturn.get(f.returnId) ?? []) {
          returnedQuantity.set(l.orderLineId, (returnedQuantity.get(l.orderLineId) ?? 0) + l.quantity);
        }
        return { requestId: f.id, requestedMinor: f.requestedMinor, lines: f.lines, returnedQuantity };
      });
      out.set(oid, { links: bucket.links, allocations });
    }
    return out;
  }).then((entry) => entry ?? { links: new Map(), allocations: [] });
}

function loadRefundRows(ctx: AdminGraphqlCtx, order: OrderRow) {
  return once(ctx, `order-refunds:${order.id}`, async () => {
    const rows = await loadOrderRefundList(ctx, order.id);
    if (!rows.length) return { rows, lines: [] as (typeof refundLines.$inferSelect)[] };
    const refundIds = new Set(rows.map((r) => r.id));
    const allLines = await loadOrderRefundLines(ctx, order.id);
    return { rows, lines: allLines.filter((l) => refundIds.has(l.refundId)) };
  });
}

type ReturnMoneyReceipt = { requestId: string; asOf: Date };

// A return replay can reach the same payments via Order, Refund and OrderTransaction.
// Apply one cutoff to the transaction list, refund groups and current price calculations.
function loadMoneyHistory(ctx: AdminGraphqlCtx, order: OrderRow, receipt?: ReturnMoneyReceipt) {
  return once(ctx, `order-money:${order.id}:${receipt?.requestId ?? "current"}`, async () => {
    const [refunds, transactions, [transition]] = await Promise.all([
      loadRefundRows(ctx, order), allOrderTransactions(ctx, order),
      receipt ? ctx.db.select({ seq: govRequests.writeSeq }).from(govRequests)
        .where(and(eq(govRequests.orgId, ctx.orgId), eq(govRequests.id, receipt.requestId))) : [],
    ]);
    if (!receipt) return { ...refunds, txRows: transactions };
    const history = refundHistoryAt(refunds.rows, transactions, transition?.seq ?? null, receipt.asOf);
    const ids = new Set(history.rows.map(row => row.id));
    return { ...history, lines: refunds.lines.filter(line => ids.has(line.refundId)) };
  });
}

// One governed payment request can book several provider refunds and gift or store credits.
// The mutation, the order and direct node reads must all project the same group.
async function loadRefundGroups(ctx: AdminGraphqlCtx, order: OrderRow, receipt: ReturnMoneyReceipt | undefined = orderReceipt(ctx, order)) {
  return once(ctx, `refund-groups:${order.id}:${receipt?.requestId ?? "current"}`, async () => {
    if (!receipt) {
      const { rows, lines } = await loadRefundRows(ctx, order);
      if (!rows.length) {
        return {
          groups: [] as RefundGroup[],
          byReturn: new Map<string, RefundGroup[]>(),
          txRows: [] as TransactionRow[],
          shop: undefined,
          node: () => null as unknown as ReturnType<typeof refundNode>,
        };
      }
      const [txRows, states, plans] = await Promise.all([
        allOrderTransactions(ctx, order), loadOrderStates(ctx, order), loadOrderRefundPlans(ctx, order.id),
      ]);
      const groups = refundGroups(rows, lines, plans, txRows);
      const { links, allocations: returns } = await loadOrderReturnRefunds(ctx, order.id, rows, plans);
      const lineMap = new Map(states.map((s) => [s.line.id, s]));
      const shopPrices = await loadShopLineMoney(ctx, order);
      const ledger = marketRefundLedger(order, groups, lines, states, returns, txRows);
      const byReturn = new Map<string, RefundGroup[]>();
      const linked = new Map<string, string>();
      for (const group of groups) {
        const id = refundRequestIds(group).map(requestId => links.get(requestId)).find(Boolean);
        if (!id) continue;
        linked.set(group.key, id);
        const list = byReturn.get(id) ?? [];
        list.push(group);
        byReturn.set(id, list);
      }
      return { groups, byReturn, txRows, shop: ledger?.shop, node: (group: RefundGroup) => {
        const parts = ledger?.parts.get(group.key) ?? refundParts(order, group, lines, states, returns);
        return refundNode(ctx, group, linked.get(group.key), order, parts, lineMap, txRows, shopPrices, ledger?.shop);
      } };
    }
    const [{ rows, lines, txRows }, states, plans] = await Promise.all([
      loadMoneyHistory(ctx, order, receipt), loadOrderStates(ctx, order), loadOrderRefundPlans(ctx, order.id),
    ]);
    const groups = refundGroups(rows, lines, plans, txRows);
    const { links, allocations: returns } = await loadOrderReturnRefunds(ctx, order.id, rows, plans);
    const lineMap = new Map(states.map((s) => [s.line.id, s]));
    const shopPrices = await loadShopLineMoney(ctx, order);
    const ledger = marketRefundLedger(order, groups, lines, states, returns, txRows);
    const byReturn = new Map<string, RefundGroup[]>();
    const linked = new Map<string, string>();
    for (const group of groups) {
      const id = refundRequestIds(group).map(requestId => links.get(requestId)).find(Boolean);
      if (!id) continue;
      linked.set(group.key, id);
      const list = byReturn.get(id) ?? [];
      list.push(group);
      byReturn.set(id, list);
    }
    return { groups, byReturn, txRows, shop: ledger?.shop, node: (group: RefundGroup) => {
      const parts = ledger?.parts.get(group.key) ?? refundParts(order, group, lines, states, returns);
      return refundNode(ctx, group, linked.get(group.key), order, parts, lineMap, txRows, shopPrices, ledger?.shop);
    } };
  });
}

export function returnRefundResolvers(ctx: AdminGraphqlCtx, order: OrderRow, returnId: string, receipt?: ReturnMoneyReceipt) {
  return {
    refunds: async (args: PageArgs) => {
      const { byReturn, node } = await loadRefundGroups(ctx, order, receipt);
      return paginate("Refund", byReturn.get(returnId) ?? [], group => group.anchor.id, args, node);
    },
    transactions: async (args: PageArgs) => {
      const { byReturn, txRows, shop } = await loadRefundGroups(ctx, order, receipt);
      const ids = new Set((byReturn.get(returnId) ?? []).flatMap(group => refundTransactions(group, txRows).map(t => t.id)));
      return paginate("OrderTransaction", txRows.filter(t => ids.has(t.id)), t => t.id, args,
        t => transactionNode(ctx, t, order, shop?.transactions.get(t.id)));
    },
  };
}

export async function findRefundNode(ctx: AdminGraphqlCtx, order: OrderRow, id: string) {
  const { groups, node } = await loadRefundGroups(ctx, order);
  const group = groups.find((g) => g.key === id || g.rows.some((row) => row.id === id));
  return group ? node(group) : null;
}

const loadOrderStates = (ctx: AdminGraphqlCtx, order: OrderRow): Promise<LineState[]> =>
  batched<LineState[]>(ctx, "order-states", order.id, async (orderIds) => {
    const lines = await ctx.db.select(orderLineColumns).from(orderLines)
      .where(and(eq(orderLines.orgId, ctx.orgId), inArray(orderLines.orderId, orderIds)))
      .orderBy(asc(orderLines.shopifyLinePosition), asc(orderLines.productTitle), asc(orderLines.variantTitle), asc(orderLines.id));
    if (!lines.length) return new Map();
    const applied = sql`exists (select 1 from ${refundPlans} where ${refundPlans.orgId} = ${refundLines.orgId}
      and ${refundPlans.requestId} = ${refundLines.refundId} and ${refundPlans.restocked})`;
    const nonRestocked = sql`sum(${returnDispositions.quantity}) filter (where ${returnDispositions.dispositionType} <> 'RESTOCKED')`;
    const resolved = sql`sum(${returnDispositions.quantity}) filter (where ${returnDispositions.resolvesDispositionId} is not null)`;
    const [done, claims, disposed] = await Promise.all([
      ctx.db.select({ orderLineId: fulfillmentLines.orderLineId, quantity: sql<number>`sum(${fulfillmentLines.quantity})::int` })
        .from(fulfillmentLines)
        .innerJoin(fulfillments, and(eq(fulfillments.orgId, fulfillmentLines.orgId), eq(fulfillments.id, fulfillmentLines.fulfillmentId)))
        .where(and(eq(fulfillmentLines.orgId, ctx.orgId), inArray(fulfillmentLines.orderId, orderIds), inArray(fulfillments.status, [...ACTIVE_FULFILLMENT])))
        .groupBy(fulfillmentLines.orderLineId),
      ctx.db.select({
        orderLineId: refundLines.orderLineId,
        cancelled: sql<number>`coalesce(sum(${refundLines.quantity}) filter (where ${refundLines.restockType} = 'CANCEL'), 0)::int`,
        confirmedCancelled: sql<number>`coalesce(sum(${refundLines.quantity}) filter (where ${refundLines.restockType} = 'CANCEL' and ${refunds.status} <> 'pending'), 0)::int`,
        returned: sql<number>`coalesce(sum(${refundLines.quantity}) filter (where ${refundLines.restockType} = 'RETURN'), 0)::int`,
        noRestock: sql<number>`coalesce(sum(${refundLines.quantity}) filter (where ${refundLines.restockType} = 'NO_RESTOCK' and ${refunds.status} <> 'failed'), 0)::int`,
        refunded: sql<number>`coalesce(sum(${refundLines.quantity}) filter (where ${refunds.status} <> 'failed'), 0)::int`,
      }).from(refundLines)
        .innerJoin(refunds, and(eq(refunds.orgId, refundLines.orgId), eq(refunds.id, refundLines.refundId)))
        .where(and(eq(refundLines.orgId, ctx.orgId), inArray(refundLines.orderId, orderIds),
          inArray(refundLines.restockType, ["CANCEL", "RETURN", "NO_RESTOCK"]),
          sql`(${refunds.status} <> 'failed' or (${refundLines.restockType} <> 'NO_RESTOCK' and ${applied}))`))
        .groupBy(refundLines.orderLineId),
      ctx.db.select({
        id: returnLines.id, orderLineId: returnLines.orderLineId,
        quantity: sql<number>`(${returnLines.restockedQuantity} + coalesce(${nonRestocked}, 0) - coalesce(${resolved}, 0))::int`,
      }).from(returnLines).leftJoin(returnDispositions, and(
        eq(returnDispositions.orgId, returnLines.orgId), eq(returnDispositions.returnLineItemId, returnLines.id),
      )).where(and(eq(returnLines.orgId, ctx.orgId), inArray(returnLines.orderId, orderIds)))
        .groupBy(returnLines.orgId, returnLines.id),
    ]);
    const byLine = new Map(done.map((d) => [d.orderLineId, d.quantity]));
    const claimsByLine = new Map(claims.map((c) => [c.orderLineId, c]));
    const disposedByLine = new Map<string, number>();
    for (const row of disposed) disposedByLine.set(row.orderLineId, (disposedByLine.get(row.orderLineId) ?? 0) + row.quantity);
    const grouped = new Map<string, LineState[]>();
    for (const line of lines) {
      const ordered = orderedQuantity(line);
      const fulfilled = byLine.get(line.id) ?? 0;
      const claim = claimsByLine.get(line.id);
      const cancelledByRefund = claim?.cancelled ?? 0;
      const confirmedCancelled = claim?.confirmedCancelled ?? 0;
      const returnedByRefund = claim?.returned ?? 0;
      const noRestockRefunded = claim?.noRestock ?? 0;
      const refunded = claim?.refunded ?? 0;
      const currentQuantity = Math.max(0, ordered - refunded);
      const returnable = Math.max(0, fulfilled - returnedByRefund - (disposedByLine.get(line.id) ?? 0));
      const remaining = Math.max(0, ordered - fulfilled - cancelledByRefund);
      const nonFulfillableQuantity = Math.min(Math.max(0, ordered - fulfilled), cancelledByRefund);
      const refundableQuantity = Math.max(0, ordered - refunded);
      let list = grouped.get(line.orderId);
      if (!list) grouped.set(line.orderId, (list = []));
      list.push({
        line, ordered, fulfilled, cancelledByRefund, confirmedCancelled,
        returnedByRefund, noRestockRefunded, refunded, currentQuantity,
        returnable, remaining, nonFulfillableQuantity, refundableQuantity,
      });
    }
    return grouped;
  }).then((states) => states ?? []);

/**
 * One kind of row of every order whose resolvers ask for it in the same turn, read in one statement: a page of orders reads its rows once, not
 * once an order (IMPSUBREV1G: 4 statements an order for a subtotal). The batch is read once the page's resolvers have all asked.
 */
const pageBatches = new WeakMap<AdminGraphqlCtx, Map<string, { ids: Set<string>; rows: Promise<Map<string, unknown[]>> }>>();
function rowsOfPage<T extends { orderId: string }>(ctx: AdminGraphqlCtx, kind: string, orderId: string, read: (orderIds: string[]) => Promise<T[]>): Promise<T[]> {
  return once(ctx, `${kind}:${orderId}`, () => {
    const batches = pageBatches.get(ctx) ?? pageBatches.set(ctx, new Map()).get(ctx)!;
    let batch = batches.get(kind);
    if (!batch) {
      const ids = new Set<string>();
      const rows = new Promise((resolve) => setImmediate(resolve)).then(async () => {
        batches.delete(kind);
        const byOrder = new Map<string, unknown[]>();
        for (const row of await read([...ids])) (byOrder.get(row.orderId) ?? byOrder.set(row.orderId, []).get(row.orderId)!).push(row);
        return byOrder;
      });
      batches.set(kind, batch = { ids, rows });
    }
    batch.ids.add(orderId);
    return batch.rows.then((byOrder) => (byOrder.get(orderId) ?? []) as T[]);
  });
}

/** An imported order's lines, and its refunds and refund lines, as its subtotals read them (orders/edit.ts importedSubtotals), read for the page. */
const loadImportedLines = (ctx: AdminGraphqlCtx, order: OrderRow) => rowsOfPage(ctx, "page-order-lines", order.id, (ids) =>
  ctx.db.select({ orderId: orderLines.orderId, id: orderLines.id, quantity: orderLines.quantity, unitPriceMinor: orderLines.unitPriceMinor,
    discountMinor: orderLines.discountMinor, taxMinor: orderLines.taxMinor, editedQuantity: orderLines.editedQuantity })
    .from(orderLines).where(and(eq(orderLines.orgId, ctx.orgId), inArray(orderLines.orderId, ids))));
const loadImportedRefunds = (ctx: AdminGraphqlCtx, order: OrderRow) => Promise.all([
  rowsOfPage(ctx, "page-refunds", order.id, (ids) =>
    ctx.db.select({ orderId: refunds.orderId, id: refunds.id, status: refunds.status, shippingMinor: refunds.shippingMinor, taxMinor: refunds.taxMinor })
      .from(refunds).where(and(eq(refunds.orgId, ctx.orgId), inArray(refunds.orderId, ids)))),
  rowsOfPage(ctx, "page-refund-lines", order.id, (ids) =>
    ctx.db.select({ orderId: refundLines.orderId, refundId: refundLines.refundId, amountMinor: refundLines.amountMinor, subtotalMinor: refundLines.subtotalMinor,
      taxMinor: refundLines.taxMinor }).from(refundLines).where(and(eq(refundLines.orgId, ctx.orgId), inArray(refundLines.orderId, ids)))),
]);

const loadShopLineMoney = (ctx: AdminGraphqlCtx, order: OrderRow) =>
  once(ctx, `order-shop-lines:${order.id}`, async () => shopOrderLines(order, (await loadOrderStates(ctx, order)).map((s) => s.line)));

function loadOrderFulfillmentRows(ctx: AdminGraphqlCtx, orderId: string): Promise<FulfillmentRow[]> {
  return batched<FulfillmentRow[]>(ctx, "order-fulfillments-rows", orderId, async (orderIds) => {
    const rows = await ctx.db.select().from(fulfillments)
      .where(and(eq(fulfillments.orgId, ctx.orgId), inArray(fulfillments.orderId, orderIds)))
      .orderBy(asc(fulfillments.createdAt), asc(fulfillments.id));
    return Map.groupBy(rows, (r) => r.orderId);
  }).then((rows) => rows ?? []);
}

function loadOrderFulfillmentLines(ctx: AdminGraphqlCtx, orderId: string) {
  return batched<(typeof fulfillmentLines.$inferSelect)[]>(ctx, "order-fulfillment-lines", orderId, async (orderIds) => {
    const rows = await ctx.db.select().from(fulfillmentLines)
      .where(and(eq(fulfillmentLines.orgId, ctx.orgId), inArray(fulfillmentLines.orderId, orderIds)))
      .orderBy(asc(fulfillmentLines.orderLineId));
    return Map.groupBy(rows, (r) => r.orderId);
  }).then((rows) => rows ?? []);
}

function loadOrderFulfillments(ctx: AdminGraphqlCtx, order: OrderRow) {
  return once(ctx, `order-fulfillments:${order.id}`, async () => {
    const rows = await loadOrderFulfillmentRows(ctx, order.id);
    if (!rows.length) {
      return { rows, node: () => null as unknown as ReturnType<typeof fulfillmentNode> };
    }
    const [lines, states, prices] = await Promise.all([
      loadOrderFulfillmentLines(ctx, order.id),
      loadOrderStates(ctx, order),
      loadShopLineMoney(ctx, order),
    ]);
    const lineMap = new Map(states.map((s) => [s.line.id, s]));
    const amounts = shopFulfillmentMoney(prices, states.map((s) => s.line), rows, lines);
    return { rows, node: (f: FulfillmentRow, idx: number) =>
      fulfillmentNode(ctx, f, order, idx, lines.filter((l) => l.fulfillmentId === f.id), lineMap, prices, amounts) };
  });
}

function loadCustomerById(ctx: AdminGraphqlCtx, id: string): Promise<CustomerRow | null> {
  return batched<CustomerRow>(ctx, "customer-by-id", id, async (ids) => {
    const rows = await ctx.db.select().from(customers).where(and(eq(customers.orgId, ctx.orgId), inArray(customers.id, ids)));
    return new Map(rows.map((r) => [r.id, r]));
  }).then((row) => row ?? null);
}

function loadOrderEdits(ctx: AdminGraphqlCtx, orderId: string) {
  return batched<{ priceDifferenceMinor: bigint; taxDifferenceMinor: bigint }[]>(ctx, "order-edits", orderId, async (orderIds) => {
    const rows = await ctx.db.select({
      orderId: orderEdits.orderId,
      priceDifferenceMinor: orderEdits.priceDifferenceMinor,
      taxDifferenceMinor: orderEdits.taxDifferenceMinor,
    }).from(orderEdits).where(and(eq(orderEdits.orgId, ctx.orgId), inArray(orderEdits.orderId, orderIds)));
    const grouped = new Map<string, { priceDifferenceMinor: bigint; taxDifferenceMinor: bigint }[]>();
    for (const r of rows) {
      let list = grouped.get(r.orderId);
      if (!list) grouped.set(r.orderId, (list = []));
      list.push({ priceDifferenceMinor: r.priceDifferenceMinor, taxDifferenceMinor: r.taxDifferenceMinor });
    }
    return grouped;
  }).then((rows) => rows ?? []);
}

function loadOrderDiscounts(ctx: AdminGraphqlCtx, orderId: string) {
  return batched<{ code: string }[]>(ctx, "order-discounts", orderId, async (orderIds) => {
    const rows = await ctx.db.select({ orderId: orderDiscounts.orderId, code: orderDiscounts.code })
      .from(orderDiscounts)
      .where(and(eq(orderDiscounts.orgId, ctx.orgId), inArray(orderDiscounts.orderId, orderIds)))
      .orderBy(asc(orderDiscounts.code));
    const grouped = new Map<string, { code: string }[]>();
    for (const r of rows) {
      let list = grouped.get(r.orderId);
      if (!list) grouped.set(r.orderId, (list = []));
      list.push({ code: r.code });
    }
    return grouped;
  }).then((rows) => rows ?? []);
}

function loadOrderFulfillmentOrders(ctx: AdminGraphqlCtx, orderId: string): Promise<FulfillmentOrderRow[]> {
  const location = shipmentLocationScope(ctx, fulfillmentOrders.locationId);
  return batched<FulfillmentOrderRow[]>(ctx, "order-fulfillment-orders", orderId, async (orderIds) => {
    const rows = await ctx.db.select().from(fulfillmentOrders)
      .where(and(eq(fulfillmentOrders.orgId, ctx.orgId), inArray(fulfillmentOrders.orderId, orderIds), location))
      .orderBy(asc(fulfillmentOrders.createdAt), asc(fulfillmentOrders.id));
    return Map.groupBy(rows, (r) => r.orderId);
  }).then((rows) => rows ?? []);
}

export async function loadFulfillmentNode(ctx: AdminGraphqlCtx, order: OrderRow, id: string) {
  const { rows, node } = await loadOrderFulfillments(ctx, order);
  const index = rows.findIndex((row) => row.id === id);
  return index >= 0 ? node(rows[index], index) : null;
}

export function orderNode(ctx: ReturnContext, order: OrderRow) {
  const receipt = orderReceipt(ctx, order);
  const saved = receipt?.money;
  const o = saved ? {
    ...order, financialStatus: saved.financialStatus, refundedMinor: BigInt(saved.refundedMinor), updatedAt: new Date(saved.updatedAt),
  } : order;
  const m = orderMoney(o);
  const charges = shopifyCharges(o);
  const status = ctx.orderStatus;
  const cartToken = async () => {
    const checkoutId = shopperCheckoutId(o);
    if (!checkoutId) return null;
    const [checkout] = await rowsOfPage(ctx, "page-order-checkouts", checkoutId, (ids) =>
      ctx.db.select({ orderId: checkouts.id, cartId: checkouts.cartId }).from(checkouts)
        .where(and(eq(checkouts.orgId, ctx.orgId), inArray(checkouts.id, ids))));
    return checkout ? publicCartToken(ctx.orgId, checkout.cartId) : null;
  };
  const loadStates = () => loadOrderStates(ctx, o);
  const loadRefunds = () => receipt ? loadMoneyHistory(ctx, o, receipt) : loadRefundRows(ctx, o);
  const loadEdits = () => loadOrderEdits(ctx, o.id);
  const loadDiscounts = () => loadOrderDiscounts(ctx, o.id);

  const shipped = shopifyFulfillment(o);
  const fulfillmentStatus = shipped === "partial" ? "PARTIALLY_FULFILLED" : shipped.toUpperCase();
  const { placed } = orderSubtotals(o, o.totalMinor, { ...o, ...shopperPrices(o) });
  // An imported order's subtotal is Shopify's (importedSubtotal), or m1/v1's, the stored lines, when that is not known.
  const importedPlaced = (lines: Parameters<typeof importedSubtotal>[1]) => importedSubtotal(o, lines) ?? { minor: o.subtotalMinor, shopMinor: o.shopSubtotalMinor };
  const subtotal = o.source === null ? placed : !pricesHoldTax(o) ? importedPlaced([]) : null;
  const cancelReason = o.cancelReason && CANCEL_REASONS.has(o.cancelReason.toUpperCase()) ? o.cancelReason.toUpperCase() : o.cancelReason ? "OTHER" : null;

  return {
    __typename: "Order",
    ...returnOrderResolvers(ctx, o),
    id: adminGid("Order", o.legacyId),
    legacyResourceId: String(o.legacyId),
    name: displayOrderName(o),
    cartToken,
    checkoutToken: cartToken,
    ...merchantMetafields(ctx, "ORDER", o.id),
    statusPageUrl: () => status?.secret ? orderStatusLink(status.publicUrl, status.secret, o, status.now()) : null,
    email: o.email,
    phone: o.phone,
    note: o.note,
    tags: o.tags,
    // Shopify: currencyCode is the shop's currency, presentmentCurrencyCode the one the customer paid in (they differ for a market's order).
    currencyCode: (o.shopCurrency ?? o.currency).trim(),
    presentmentCurrencyCode: o.currency.trim(),
    // db/0287: the latest risk assessment's level; Shopify answers LOW for an order with no assessment.
    riskLevel: o.riskLevel ?? "LOW",
    canMarkAsPaid: async () => !manualPaymentRefusal(o) && currentTotal(o, await loadEdits()) > 0n,
    displayFinancialStatus: o.financialStatus.toUpperCase(),
    displayFulfillmentStatus: fulfillmentStatus,
    cancelledAt: o.cancelledAt ? iso(o.cancelledAt) : null,
    cancelReason,
    closed: o.status === "closed",
    closedAt: o.status === "closed" ? iso(o.updatedAt) : null,
    createdAt: iso(o.createdAt),
    processedAt: iso(o.placedAt),
    updatedAt: iso(o.updatedAt),
    customAttributes: o.attributes ?? [],
    shippingAddress: mailingAddressNode(o.shippingAddress, derivedLegacyId(`ship:${o.id}`)),
    billingAddress: mailingAddressNode(o.billingAddress, derivedLegacyId(`bill:${o.id}`)),
    // Shopify: the line items after discounts, before returns, tax and shipping; the order webhook's subtotal_price (orderSubtotals). An imported
    // order's is Shopify's (importedSubtotal), as its webhook shows it, else m1/v1's; its lines are read only when its prices hold their tax.
    subtotalPriceSet: subtotal ? m(subtotal.minor, subtotal.shopMinor) : async () => {
      const shown = importedPlaced(await loadImportedLines(ctx, o));
      return m(shown.minor, shown.shopMinor);
    },
    totalDiscountsSet: m(charges.discountMinor, o.shopDiscountMinor),
    taxesIncluded: shownTaxesIncluded(o),
    totalShippingPriceSet: m(charges.shippingMinor, charges.shippingMinor === o.shippingMinor ? o.shopShippingMinor : null),
    totalTaxSet: m(o.taxMinor, o.shopTaxMinor),
    // An imported order's total holds what its returns kept as fees, as Shopify's does (0 on a native order; orders/imported-refunds.ts).
    totalPriceSet: m(shopifyTotalMinor(o), o.shopTotalMinor),
    totalRefundedSet: async () => {
      if (o.refundedMinor === 0n || !isMarketOrder(o)) return m(sumMinor([o.refundedMinor, refundExcess(o)]));
      const shop = (await loadRefundGroups(ctx, o)).shop;
      return m(o.refundedMinor, shop?.presentmentTotal === o.refundedMinor ? shop.total : undefined);
    },
    paymentTerms: async () => (await orderPaymentTerms(ctx, o))?.terms ?? null,
    paymentGatewayNames: async () => paymentGatewayNames(await loadOrderTransactions(ctx, o)),
    currentTotalPriceSet: async () => {
      const { rows, lines } = await loadRefunds();
      const current = displayCurrentTotal(o, await loadEdits(), rows, lines);
      return m(current, current === o.totalMinor ? o.shopTotalMinor : null);
    },
    currentSubtotalPriceSet: async () => {
      // A native order's current money is one computation (orders/edit.ts currentOrderMoney), the order webhook's too; an imported order's is
      // Shopify's (importedSubtotals), its webhook's current_subtotal_price. An imported order is history: no edit changes it (orders/common.ts).
      // When its subtotal is not known it is m1/v1's, computed as m1/v1 did: the stored lines at their ordered quantities, no refund taken off.
      if (o.source === null) {
        const [{ rows, lines }, states, edits] = await Promise.all([loadRefunds(), loadStates(), loadEdits()]);
        const { subtotal } = currentOrderMoney(o, edits, rows, lines, new Map(states.map((s) => [s.line.id, s.line.unitPriceMinor])));
        return m(subtotal.minor, subtotal.shopMinor);
      }
      const [lines, [rows, refunded]] = await Promise.all([
        loadImportedLines(ctx, o),
        receipt ? loadRefunds().then(({ rows, lines }) => [rows, lines] as const) : loadImportedRefunds(ctx, o),
      ]);
      const shown = importedSubtotals(o, lines, rows, refunded);
      if (shown) return m(shown.current.minor, shown.current.shopMinor);
      return m(sumMinor(lines.map((l) => multiplyMinor(l.unitPriceMinor, BigInt(orderedQuantity(l))))));
    },
    discountCodes: async () => (await loadDiscounts()).map((d) => d.code),
    fullyPaid: o.financialStatus === "paid" || o.financialStatus === "partially_refunded" || o.financialStatus === "refunded",
    unpaid: o.financialStatus === "pending" || o.financialStatus === "authorized",
    customer: async () => {
      if (!o.customerId) return null;
      const c = await loadCustomerById(ctx, o.customerId);
      return c ? customerNode(ctx, c) : null;
    },
    lineItems: async (args: PageArgs) => {
      const states = await loadStates();
      const shopPrices = await loadShopLineMoney(ctx, o);
      return paginate("LineItem", states, (s) => s.line.id, args, (s) => lineItemNode(ctx, o, s, m, shopPrices.get(s.line.id)));
    },
    capturable: async () => !!(await authorizationView(ctx, o))?.capturable,
    totalCapturableSet: async () => m((await authorizationView(ctx, o))?.capturableMinor ?? 0n),
    transactions: async ({ first, capturable, manuallyResolvable }: {
      first?: number | null; capturable?: boolean | null; manuallyResolvable?: boolean | null;
    }) => {
      const rows = await loadOrderTransactions(ctx, o);
      const filtered = capturable != null || manuallyResolvable != null;
      const active = filtered ? await authorizationView(ctx, o) : null;
      const matches = !filtered ? rows : rows.filter(t =>
        (capturable == null || (active?.id === t.id && active.capturable) === capturable) &&
        (manuallyResolvable == null || (active?.id === t.id && active.resolvable) === manuallyResolvable));
      const sliced = first != null ? matches.slice(0, Math.max(0, first)) : matches;
      const shop = isMarketOrder(o) && sliced.some((t) => t.kind === "refund") ? (await loadRefundGroups(ctx, o)).shop : null;
      const payments = shopPaymentMoney(o, rows);
      return sliced.map((t) => transactionNode(ctx, t, o, shop?.transactions.get(t.id) ?? payments.get(t.id)));
    },
    fulfillments: async ({ first }: { first?: number | null }) => {
      const { rows, node } = await loadOrderFulfillments(ctx, o);
      const sliced = first != null ? rows.slice(0, Math.max(0, first)) : rows;
      return sliced.map(node);
    },
    fulfillmentOrders: async (args: PageArgs) => {
      const location = shipmentLocationScope(ctx, fulfillmentOrders.locationId);
      const fos = await loadOrderFulfillmentOrders(ctx, o.id);
      const items: FulfillmentOrderProjection[] = fos.map((fo) => ({
        ...fo, storedId: fo.id, id: adminGid("FulfillmentOrder", fo.legacyId),
      }));
      if (!items.length && !location && o.status !== "cancelled") {
        const defaultLoc = (await loadAllLocations(ctx)).find((l) => l.active)?.id ?? null;
        items.push({
          id: adminGid("FulfillmentOrder", o.legacyId), status: o.fulfillmentStatus === "fulfilled" ? "closed" : "open",
          locationId: defaultLoc, createdAt: o.createdAt, updatedAt: o.updatedAt,
        });
      }
      return paginate("FulfillmentOrder", items, (fo) => fo.id, args, (fo) => fulfillmentOrderNode(ctx, o, fo));
    },
    refunds: async ({ first }: { first?: number | null }) => {
      const { groups, node } = await loadRefundGroups(ctx, o);
      return (first == null ? groups : groups.slice(0, Math.max(0, first))).map(node);
    },
  };
}

type FulfillmentOrderProjection = {
  fulfillAt?: Date | null;
  id: string;
  storedId?: string;
  status: string;
  /** db/0830. A synthetic fulfilment order of an untouched order has submitted nothing. */
  requestStatus?: string;
  locationId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type FulfillmentHoldProjection = Pick<typeof fulfillmentHolds.$inferSelect, "legacyId" | "handle" | "reason" | "reasonNotes">;

export function fulfillmentHoldNode(hold: FulfillmentHoldProjection) {
  const parts = hold.reason.replaceAll("_", " ");
  return {
    id: adminGid("FulfillmentHold", hold.legacyId),
    handle: hold.handle,
    reason: hold.reason.toUpperCase(),
    reasonNotes: hold.reasonNotes,
    displayReason: parts[0]!.toUpperCase() + parts.slice(1),
  };
}

export function fulfillmentOrderNode(ctx: AdminGraphqlCtx, order: OrderRow, fo: FulfillmentOrderProjection) {
  return {
    __typename: "FulfillmentOrder",
    id: fo.id,
    fulfillAt: fo.fulfillAt?.toISOString() ?? null,
    status: fo.status.toUpperCase(),
    requestStatus: (fo.requestStatus ?? "unsubmitted").toUpperCase(),
    createdAt: iso(fo.createdAt),
    updatedAt: iso(fo.updatedAt),
    order: () => orderNode(ctx, order),
    assignedLocation: async () => {
      const loc = fo.locationId ? (await loadLocationMap(ctx)).get(fo.locationId) : undefined;
      const addr = loc?.address ?? {};
      return {
        location: loc ? locationNode(ctx, loc) : null,
        name: loc?.name ?? "Default",
        address1: addr.address1 ?? null,
        address2: addr.address2 ?? null,
        city: addr.city ?? null,
        countryCode: isoCountryCode(addr.countryCode, "US"),
        phone: addr.phone ?? null,
        province: addr.province ?? null,
        zip: addr.zip ?? null,
      };
    },
    fulfillmentHolds: async () => {
      if (!fo.storedId) return [];
      const active = await ctx.db.select().from(fulfillmentHolds).where(and(
        eq(fulfillmentHolds.orgId, ctx.orgId),
        eq(fulfillmentHolds.fulfillmentOrderId, fo.storedId),
        isNull(fulfillmentHolds.releasedAt),
      )).orderBy(asc(fulfillmentHolds.legacyId));
      return active.map(fulfillmentHoldNode);
    },
    lineItems: async (args: PageArgs) => {
      const states = await loadOrderStates(ctx, order);
      const shopPrices = await loadShopLineMoney(ctx, order);
      const assignments = fo.storedId
        ? new Map(foLineStates(await once(ctx, `order-assignments:${order.id}`, () => readSnapshot(ctx.db, order)), fo.storedId)
          .map((state) => [state.line.id, state]))
        : null;
      const active = states.filter((state) => assignments ? assignments.has(state.line.id) : state.ordered > 0);
      return paginate("FulfillmentOrderLineItem", active, (state) => state.line.id, args, (state) => {
        const { line, ordered, fulfilled, remaining } = state;
        const assignment = assignments?.get(line.id);
        return {
          __typename: "FulfillmentOrderLineItem",
          id: adminGid("FulfillmentOrderLineItem", line.id),
          totalQuantity: assignment?.assigned ?? ordered,
          remainingQuantity: assignment?.remaining ?? remaining,
          sku: line.sku,
          productTitle: line.productTitle,
          variantTitle: line.variantTitle,
          lineItem: lineItemNode(ctx, order, state, orderMoney(order), shopPrices.get(line.id)),
          variant: async () => {
            if (!line.variantId) return null;
            const v = await loadVariantById(ctx, line.variantId);
            if (!v) return null;
            const p = await loadProductById(ctx, v.productId);
            return p ? variantNode(ctx, v, p) : null;
          },
        };
      });
    },
  };
}

// ---- Customers ------------------------------------------------------------------------------

type CustomerOrderStats = { ordersCount: number; spentMinor: bigint; latestCurrency: string | null };

function loadCustomerAddresses(ctx: AdminGraphqlCtx, customerId: string): Promise<AddressRow[]> {
  return batched<AddressRow[]>(ctx, "customer-addresses", customerId, async (customerIds) => {
    const rows = await ctx.db.select().from(customerAddresses)
      .where(and(eq(customerAddresses.orgId, ctx.orgId), inArray(customerAddresses.customerId, customerIds)))
      .orderBy(desc(customerAddresses.isDefault), asc(customerAddresses.legacyId));
    return Map.groupBy(rows, (r) => r.customerId);
  }).then((rows) => rows ?? []);
}

function loadCustomerOrderStats(ctx: AdminGraphqlCtx, customerId: string): Promise<CustomerOrderStats> {
  const since = ordersCutoff(ctx.credential);
  return batched<CustomerOrderStats>(ctx, "customer-order-stats", customerId, async (customerIds) => {
    const paidFilter = sql`filter (where ${orders.financialStatus} in ('paid', 'partially_refunded', 'refunded') and ${orders.capturedMinor} > ${orders.refundedMinor})`;
    const rows = await ctx.db.select({
      customerId: orders.customerId,
      ordersCount: sql<number>`count(*)::int`,
      paidCapturedMinor: sql<string>`coalesce(sum(${orders.capturedMinor}) ${paidFilter}, 0)::text`,
      paidRefundedMinor: sql<string>`coalesce(sum(${orders.refundedMinor}) ${paidFilter}, 0)::text`,
      latestCurrency: sql<string | null>`(array_agg(trim(${orders.currency}) order by ${orders.createdAt} desc, ${orders.number} desc))[1]`,
    }).from(orders)
      .where(and(eq(orders.orgId, ctx.orgId), inArray(orders.customerId, customerIds), since ? gte(orders.createdAt, since) : undefined))
      .groupBy(orders.customerId);
    return new Map(rows.flatMap((r) => r.customerId
      ? [[r.customerId, {
          ordersCount: r.ordersCount,
          spentMinor: positiveMinor(subtractMinor(BigInt(r.paidCapturedMinor), BigInt(r.paidRefundedMinor))),
          latestCurrency: r.latestCurrency,
        }]]
      : []));
  }).then((stats) => stats ?? { ordersCount: 0, spentMinor: 0n, latestCurrency: null });
}

export function customerNode(ctx: AdminGraphqlCtx, c: CustomerRow) {
  const hasPersonalData = c.redactedAt === null;
  const loadAddresses = () => (hasPersonalData ? loadCustomerAddresses(ctx, c.id) : Promise.resolve([] as AddressRow[]));
  const loadStats = () => loadCustomerOrderStats(ctx, c.id);
  const marketingState = c.redactedAt ? "REDACTED" : c.acceptsMarketing ? "SUBSCRIBED" : "NOT_SUBSCRIBED";

  return {
    __typename: "Customer",
    ...merchantMetafields(ctx, "CUSTOMER", c.id),
    id: adminGid("Customer", c.legacyId),
    legacyResourceId: String(c.legacyId),
    firstName: hasPersonalData ? c.firstName : null,
    lastName: hasPersonalData ? c.lastName : null,
    displayName: hasPersonalData ? ([c.firstName, c.lastName].filter(Boolean).join(" ") || c.email) : "",
    email: hasPersonalData ? c.email : null,
    phone: hasPersonalData ? c.phone : null,
    ...customerConsentFields(ctx, c),
    emailMarketingConsent: {
      marketingState,
      consentUpdatedAt: c.marketingConsentAt ? iso(c.marketingConsentAt) : null,
    },
    note: c.note,
    tags: c.tags,
    taxExempt: c.taxExempt,
    taxExemptions: ctx.canReadPii && hasPersonalData ? c.taxExemptions : [],
    verifiedEmail: c.emailVerifiedAt !== null,
    state: c.redactedAt ? "DISABLED" : "ENABLED",
    createdAt: iso(c.createdAt),
    updatedAt: iso(c.updatedAt),
    defaultAddress: async () => {
      const addrs = await loadAddresses();
      const def = addrs.find((a) => a.isDefault) ?? addrs[0];
      return def ? addressRowNode(def) : null;
    },
    addresses: async ({ first }: { first?: number | null }) => {
      const addrs = await loadAddresses();
      const sliced = first != null ? addrs.slice(0, Math.max(0, first)) : addrs;
      return sliced.map(addressRowNode);
    },
    addressesV2: async (args: PageArgs) => {
      if (!hasPersonalData) return emptyConnection();
      const addrs = await loadAddresses();
      return paginate("MailingAddress", addrs, (a) => String(a.legacyId), args, addressRowNode);
    },
    orders: (args: SearchPageArgs) => orderPage(ctx, args, (order) => orderNode(ctx, order), c.id),
    numberOfOrders: async () => String((await loadStats()).ordersCount),
    amountSpent: async () => {
      const stats = await loadStats();
      const currency = stats.latestCurrency ?? await shopCurrency(ctx);
      return money(stats.spentMinor, currency);
    },
  };
}

// ---- lookup helpers (used by both queries and mutations) ------------------------------------

export async function findProductByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<ProductRow | null> {
  const parsed = parseTypedGid(rawId, "Product");
  if (!parsed) return null;
  const cond = parsed.kind === "legacy" ? eq(products.legacyId, parsed.legacyId) : eq(products.id, parsed.id);
  const [row] = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), cond));
  return row ?? null;
}

export async function findVariantByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<VariantRow | null> {
  const parsed = parseTypedGid(rawId, "ProductVariant");
  if (!parsed) return null;
  const cond = parsed.kind === "legacy" ? eq(variants.legacyId, parsed.legacyId) : eq(variants.id, parsed.id);
  const [row] = await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), cond));
  return row ?? null;
}

export async function findInventoryItemByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<VariantRow | null> {
  const parsed = parseTypedGid(rawId, "InventoryItem");
  if (!parsed) return null;
  const cond = parsed.kind === "legacy" ? eq(variants.legacyId, parsed.legacyId) : eq(variants.id, parsed.id);
  const [row] = await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), cond));
  return row ?? null;
}

export async function findCollectionByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<CollectionRow | null> {
  const parsed = parseTypedGid(rawId, "Collection");
  if (!parsed) return null;
  const cond = parsed.kind === "legacy" ? eq(collections.legacyId, parsed.legacyId) : eq(collections.id, parsed.id);
  const [row] = await ctx.db.select().from(collections).where(and(eq(collections.orgId, ctx.orgId), cond));
  return row ?? null;
}

export async function findOrderByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<OrderRow | null> {
  const parsed = parseTypedGid(rawId, "Order");
  if (!parsed) return null;
  const cond = parsed.kind === "legacy" ? eq(orders.legacyId, parsed.legacyId) : eq(orders.id, parsed.id);
  const [row] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), cond));
  const since = ordersCutoff(ctx.credential);
  return row && (!since || row.createdAt >= since) ? row : null;
}

export async function findCustomerByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<CustomerRow | null> {
  const parsed = parseTypedGid(rawId, "Customer");
  if (!parsed) return null;
  const cond = parsed.kind === "legacy" ? eq(customers.legacyId, parsed.legacyId) : eq(customers.id, parsed.id);
  const [row] = await ctx.db.select().from(customers).where(and(eq(customers.orgId, ctx.orgId), cond));
  return row ?? null;
}

export async function findLocationByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<LocationRow | null> {
  const parsed = parseTypedGid(rawId, "Location");
  if (!parsed) return null;
  const all = await loadAllLocations(ctx);
  if (parsed.kind === "uuid") return all.find((l) => l.id === parsed.id) ?? null;
  const target = narrowDerivedId(parsed.legacyId);
  return all.find((l) => derivedLegacyId(l.id) === target) ?? null;
}

// ---- Node resolution ------------------------------------------------------------------------

export async function resolveNodeById(ctx: AdminGraphqlCtx, rawId: string, expectedType?: string): Promise<Json | null> {
  if (!expectedType && inboundGid(rawId).startsWith("gid://shopify/Taxonomy")) return resolveTaxonomyNode(ctx, rawId);
  const parsed = parseAdminGid(rawId);
  if (!parsed || (expectedType && !parseTypedGid(rawId, expectedType))) return null;
  switch (parsed.type) {
    case "StandardMetafieldDefinitionTemplate": return parsed.query.size ? null : resolveStandardTemplateNode(parsed.id);
    // Shop/1 was this node's id before it took the shop's own (shopIdOf); a client that kept it still reaches the shop its key belongs to.
    case "Shop": return parsed.id === String(shopIdOf(ctx.orgId)) || parsed.id === "1" ? await shopNode(ctx) : null;
    case "Domain": {
      const { primaryDomain } = await shopNode(ctx);
      return parsed.id === "1" || primaryDomain.id === adminGid("Domain", parsed.id) ? primaryDomain : null;
    }
    case "DeliveryProfile":
    case "DeliveryProfileItem":
    case "DeliveryZone":
    case "DeliveryLocationGroup":
    case "DeliveryRateDefinition":
    case "DeliveryMethodDefinition": return resolveDeliveryNode(ctx, parsed.type, rawId);
    case "Product": { const p = await findProductByGid(ctx, rawId); return p ? productNode(ctx, p) : null; }
    case "DiscountCodeNode": return discountQueryResolvers.codeDiscountNode(null, { id: rawId }, ctx);
    case "DiscountNode": return resolveDiscountNode(ctx, rawId);
    case "DiscountAutomaticNode": return resolveAutomaticNode(ctx, rawId);
    case "InventoryPurchaseOrder": case "InventoryPurchaseOrderLineItem": return resolvePurchaseNode(ctx, rawId);
    case "Channel": case "Publication": return resolvePublicationNode(ctx, rawId);
    case "CartTransform": return resolveCartTransformNode(ctx, rawId);
    case "PaymentCustomization": return resolvePaymentCustomizationNode(ctx, rawId);
    case "DeliveryCustomization": return resolveDeliveryCustomizationNode(ctx, rawId);
    case "Validation": return resolveValidationNode(ctx, rawId);
    case "MarketCatalog": case "PriceList": return resolveMarketCatalogNode(ctx, rawId);
    case "MarketRelationship": return resolveMarketRelationshipNode(ctx, rawId);
    case "Market": case "MarketRegionCountry": case "MarketWebPresence": return resolveMarketNode(ctx, rawId);
    case "InventoryTransfer": case "InventoryTransferLineItem":
    case "InventoryShipment": case "InventoryShipmentLineItem": return resolveTransferNode(ctx, rawId);
    case "CalculatedOrder": case "OrderEditSession": return resolveOrderEditNode(ctx, rawId);
    case "DraftOrderLineItem": case "DraftOrder": return resolveDraftOrderNode(ctx, rawId);
    case "Blog": case "Page": case "Article": return resolveEditorialNode(ctx, rawId);
    case "Menu": case "UrlRedirect": return resolveNavigationNode(ctx, rawId);
    case "AbandonedCheckout": case "AbandonedCheckoutLineItem": return resolveAbandonedCheckoutNode(ctx, rawId);
    case "Metafield": return resolveMetafieldNode(ctx, rawId);
    case "MetafieldDefinition": return resolveMetafieldDefinitionNode(ctx, rawId);
    case "GiftCard": return resolveGiftCardNode(ctx, rawId);
    case "SavedSearch": return resolveSavedSearchNode(ctx, rawId);
    case "Segment": return resolveSegmentNode(ctx, rawId);
    case "ShopPolicy": return resolveShopPolicyNode(ctx, rawId);
    case "Metaobject": return resolveMetaobjectNode(ctx, rawId);
    case "MetaobjectDefinition": return resolveMetaobjectDefinitionNode(ctx, rawId);
    case "ProductVariant": return variantById(ctx, rawId);
    case "Collection": { const c = await findCollectionByGid(ctx, rawId); return c ? collectionNode(ctx, c) : null; }
    case "Order": { const o = await findOrderByGid(ctx, rawId); return o ? orderNode(ctx, o) : null; }
    case "OrderCancelJobResult": return orderCancelResultNode(ctx, rawId);
    case "TenderTransaction": return tenderNode(ctx, rawId);
    case "OrderTransaction": {
      const t = await findOrderTransactionByGid(ctx, rawId);
      if (!t) return null;
      const order = await findOrderByGid(ctx, adminGid("Order", t.orderId));
      if (!order) return null;
      if (!isMarketOrder(order)) return transactionNode(ctx, t, order);
      const amount = t.kind === "refund"
        ? (await loadRefundGroups(ctx, order)).shop?.transactions.get(t.id)
        : shopPaymentMoney(order, await loadOrderTransactions(ctx, order)).get(t.id);
      return transactionNode(ctx, t, order, amount);
    }
    case "PaymentTerms":
    case "PaymentTermsTemplate":
    case "PaymentSchedule": return paymentTermsNode(ctx, parsed.type, rawId);
    case "WebPixel": return webPixelNode(ctx, rawId);
    case "CustomerPaymentMethod": return savedMethodNode(ctx, rawId);
    case "MailingAddress": return savedAddressNode(ctx, rawId);
    case "Customer": { const c = await findCustomerByGid(ctx, rawId); return c ? customerNode(ctx, c) : null; }
    case "InventoryItem": { const v = await findInventoryItemByGid(ctx, rawId); return v ? inventoryItemNode(ctx, v) : null; }
    case "InventoryLevel": { return resolveInventoryLevelById(ctx, rawId); }
    case "Location": { const l = await findLocationByGid(ctx, rawId); return l ? locationNode(ctx, l) : null; }
    // Shopify's FulfillmentService is not a Node (read it with QueryRoot.fulfillmentService), so node(id) answers a fulfilment order only.
    case "ReverseDelivery":
    case "ReverseDeliveryLineItem":
    case "ReverseFulfillmentOrder":
    case "ReverseFulfillmentOrderLineItem":
    case "ReverseFulfillmentOrderDisposition": return resolveReverseNode(ctx, parsed.type, parsed.id);
    case "Return":
    case "ReturnLineItem":
    case "ReturnPolicyProfile":
    case "ReturnableFulfillment": return resolveReturnNode(ctx, rawId);
    case "FulfillmentEvent": return resolveShipmentEvent(ctx, rawId);
    case "FulfillmentOrder": return findFulfillmentOrderNode(ctx, rawId);
    case "Fulfillment": {
      const typed = parseTypedGid(rawId, "Fulfillment");
      if (!typed) return null;
      const cond = typed.kind === "legacy" ? eq(fulfillments.legacyId, typed.legacyId) : eq(fulfillments.id, typed.id);
      const location = ctx.credential.app?.scopes.has("read_orders") ? undefined : shipmentLocationScope(ctx, fulfillments.locationId);
      const [f] = await ctx.db.select().from(fulfillments).where(and(eq(fulfillments.orgId, ctx.orgId), cond, location));
      if (!f) return null;
      const [o] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, f.orderId)));
      if (!o || (ordersCutoff(ctx.credential) && o.createdAt < ordersCutoff(ctx.credential)!)) return null;
      return loadFulfillmentNode(ctx, o, f.id);
    }
    case "Refund":
    case "RefundShippingLine":
    case "OrderAdjustment": {
      const typed = parseTypedGid(rawId, parsed.type);
      if (!typed || typed.kind !== "uuid") return null;
      const [r] = await ctx.db.select().from(refunds).where(and(eq(refunds.orgId, ctx.orgId), eq(refunds.id, typed.id)));
      if (!r) return null;
      const [o] = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, r.orderId)));
      if (!o || (ordersCutoff(ctx.credential) && o.createdAt < ordersCutoff(ctx.credential)!)) return null;
      const refund = await findRefundNode(ctx, o, r.id);
      if (parsed.type === "Refund") return refund;
      if (!refund || refund.id !== adminGid("Refund", r.id)) return null;
      const connection = parsed.type === "RefundShippingLine" ? refund.refundShippingLines : refund.orderAdjustments;
      return connection({ first: 1 }).nodes[0] ?? null;
    }
    case "GenericFile":
    case "MediaImage":
    case "Video":
    case "ExternalVideo":
    case "Model3d": {
      const typed = parseTypedGid(rawId, parsed.type);
      if (!typed) return null;
      const scopes = ctx.credential.app?.scopes;
      if ((!scopes || scopes.has("read_files")) && Object.values<string>(fileTypes).includes(parsed.type)) {
        const fileId = typed.kind === "legacy" ? eq(files.legacyId, typed.legacyId) : eq(files.id, typed.id);
        const [file] = await ctx.db.select().from(files).where(and(eq(files.orgId, ctx.orgId), fileId));
        if (file && fileTypes[file.kind] === parsed.type) return fileNode(file);
      }
      if (parsed.type === "GenericFile" || (scopes && !scopes.has("read_products"))) return null;
      const cond = typed.kind === "legacy" ? eq(media.legacyId, typed.legacyId) : eq(media.id, typed.id);
      const [m] = await ctx.db.select().from(media).where(and(eq(media.orgId, ctx.orgId), cond));
      if (!m || MEDIA_TYPENAME[m.kind] !== parsed.type) return null;
      const p = m.productId ? await loadProductById(ctx, m.productId) : null;
      return mediaNode(m, p?.createdAt ?? new Date(0));
    }
    case "BulkOperation": return resolveBulkOperationNode(ctx, rawId);
    default: return null;
  }
}

async function resolveInventoryLevelById(ctx: AdminGraphqlCtx, rawId: string) {
  const parsed = parseInventoryLevelGid(rawId);
  if (!parsed) return null;
  const [v] = await ctx.db.select().from(variants).where(and(eq(variants.orgId, ctx.orgId), eq(variants.legacyId, parsed.itemLegacyId)));
  if (!v) return null;
  const loc = (await loadLocationMap(ctx)).get(parsed.locationId);
  if (!loc) return null;
  const [level] = await ctx.db.select().from(inventoryLevels)
    .where(and(eq(inventoryLevels.orgId, ctx.orgId), eq(inventoryLevels.variantId, v.id), eq(inventoryLevels.locationId, loc.id)));
  return level ? inventoryLevelNode(ctx, level, v, loc) : null;
}

// ---- QueryRoot resolvers --------------------------------------------------------------------

async function matchingLocations(ctx: AdminGraphqlCtx, args: { query?: string | null; includeInactive?: boolean | null; sortKey?: string | null }) {
  const all = await loadAllLocations(ctx);
  let rows = args.includeInactive ? [...all] : all.filter((l) => l.active);
  const expr = parseSearchQuery(args.query);
  if (expr) {
    rows = rows.filter((l) => evalSearch(
      expr,
      l,
      (item, field, op, value, prefix) => {
        if (field === "name") return matchText(item.name, value, prefix);
        if (field === "active") return matchBool(item.active, value);
        if (field === "city") return matchText(item.address?.city ?? null, value, prefix);
        if (field === "country") return matchText(item.address?.countryCode ?? item.address?.country ?? null, value, prefix, true);
        if (field === "id") return matchId(derivedLegacyId(item.id), item.id, value, "Location", op);
        return false;
      },
      (item, value, prefix) => matchText(item.name, value, prefix),
    ));
  }
  if (args.sortKey === "NAME") rows.sort((a, b) => a.name.localeCompare(b.name));
  return rows;
}

async function variantById(ctx: AdminGraphqlCtx, id: string) {
  const v = await findVariantByGid(ctx, id);
  if (!v) return null;
  const product = await loadProductById(ctx, v.productId);
  return product ? variantNode(ctx, v, product) : null;
}

async function matchingCollections(ctx: AdminGraphqlCtx, args: SearchPageArgs) {
  const rows = await ctx.db.select().from(collections).where(eq(collections.orgId, ctx.orgId));
  return filterAndSortCollections(rows, args.query, args.sortKey);
}

async function productValues(ctx: AdminGraphqlCtx, kind: "productTags" | "productTypes" | "productVendors", args: PageArgs) {
  const value = kind === "productTags" ? sql<string>`unnest(${products.tags})`
    : kind === "productTypes" ? sql<string>`${products.productType}` : sql<string>`${products.vendor}`;
  const values = ctx.db.selectDistinct({ value: value.as("value") }).from(products).where(eq(products.orgId, ctx.orgId)).as("values");
  const rows = await ctx.db.select().from(values).where(sql`${values.value} <> ''`).orderBy(values.value);
  return paginate(kind, rows, (row) => row.value, args, (row) => row.value);
}

export const queryResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  taxonomy: (_p, _args, ctx) => taxonomyNode(ctx),
  inventoryProperties: (_p, _args, ctx) => inventoryProperties(ctx),
  productTags: (_p, args, ctx) => productValues(ctx, "productTags", args),
  productTypes: (_p, args, ctx) => productValues(ctx, "productTypes", args),
  productVendors: (_p, args, ctx) => productValues(ctx, "productVendors", args),
  publicApiVersions,
  shop: (_p, _a, ctx) => shopNode(ctx),
  domain: (_p, { id }: { id: string }, ctx) => resolveNodeById(ctx, id, "Domain"),

  product: async (_p, { id }: { id: string }, ctx) => {
    const p = await findProductByGid(ctx, id);
    return p ? productNode(ctx, p) : null;
  },

  productVariant: (_p, { id }: { id: string }, ctx) => variantById(ctx, id),
  productVariants: async (_p, args: SearchPageArgs, ctx) => {
    const page = await variantPage(ctx, args);
    if (!page.nodes.length) return page;
    const ids = [...new Set(page.nodes.map((v) => v.productId))];
    const parents = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.id, ids)));
    const byId = new Map(parents.map((p) => [p.id, p]));
    const edges = page.edges.map(({ cursor, node: v }) => ({
      cursor, node: variantNode(ctx, v, byId.get(v.productId)!),
    }));
    return { edges, nodes: edges.map((edge) => edge.node), pageInfo: page.pageInfo };
  },

  productsCount: (_p, args: CountArgs, ctx) => resourceCount(ctx, "products", args),
  productVariantsCount: (_p, args: CountArgs, ctx) => resourceCount(ctx, "variants", args),
  customersCount: (_p, args: CountArgs, ctx) => resourceCount(ctx, "customers", args),
  ordersCount: (_p, args: CountArgs, ctx) => resourceCount(ctx, "orders", args),
  pendingOrdersCount: (_p, _args, ctx) => resourceCount(ctx, "orders", { query: "financial_status:pending" }),
  collectionsCount: async (_p, args: CountArgs, ctx) => countResult((await matchingCollections(ctx, args)).length, args),
  locationsCount: async (_p, args: CountArgs, ctx) => countResult((await matchingLocations(ctx, { ...args, includeInactive: true })).length, args),

  productByHandle: async (_p, { handle }: { handle: string }, ctx) => {
    const [p] = await ctx.db.select().from(products)
      .where(and(eq(products.orgId, ctx.orgId), eq(products.handle, handle.trim().toLowerCase())));
    return p ? productNode(ctx, p) : null;
  },

  products: (_p, args: SearchPageArgs, ctx) => productPage(ctx, args, (product) => productNode(ctx, product)),

  collection: async (_p, { id }: { id: string }, ctx) => {
    const c = await findCollectionByGid(ctx, id);
    return c ? collectionNode(ctx, c) : null;
  },

  collections: async (_p, args: PageArgs & { query?: string | null; sortKey?: string | null }, ctx) => {
    const filtered = await matchingCollections(ctx, args);
    return paginate("Collection", filtered, (c) => String(c.legacyId), args, (c) => collectionNode(ctx, c));
  },

  order: async (_p, { id }: { id: string }, ctx) => {
    const o = await findOrderByGid(ctx, id);
    return o ? orderNode(ctx, o) : null;
  },

  orders: (_p, args: SearchPageArgs, ctx) => orderPage(ctx, args, (order) => orderNode(ctx, order)),

  customer: async (_p, { id }: { id: string }, ctx) => {
    const c = await findCustomerByGid(ctx, id);
    return c ? customerNode(ctx, c) : null;
  },

  customers: (_p, args: SearchPageArgs, ctx) => customerPage(ctx, args, (customer) => customerNode(ctx, customer)),

  inventoryItem: async (_p, { id }: { id: string }, ctx) => {
    const v = await findInventoryItemByGid(ctx, id);
    return v ? inventoryItemNode(ctx, v) : null;
  },

  inventoryItems: async (_p, args: PageArgs & { query?: string | null }, ctx) => {
    const rows = await ctx.db.select().from(variants).where(eq(variants.orgId, ctx.orgId)).orderBy(asc(variants.legacyId));
    const expr = parseSearchQuery(args.query);
    const filtered = expr
      ? rows.filter((v) => evalSearch(
        expr,
        v,
        (item, field, op, value, prefix) => {
          if (field === "sku") return matchText(item.sku, value, prefix, !prefix);
          if (field === "tracked") return matchBool(item.inventoryTracked, value);
          if (field === "requires_shipping") return matchBool(item.requiresShipping, value);
          if (field === "created_at") return matchDate(item.createdAt, op, value);
          if (field === "updated_at") return matchDate(item.updatedAt, op, value);
          if (field === "id") return matchId(item.legacyId, item.id, value, "InventoryItem", op);
          return false;
        },
        (item, value, prefix) => matchText(item.sku, value, prefix) || matchText(item.title, value, prefix),
      ))
      : rows;
    return paginate("InventoryItem", filtered, (v) => String(v.legacyId), args, (v) => inventoryItemNode(ctx, v));
  },

  inventoryLevel: (_p, { id }: { id: string }, ctx) => resolveInventoryLevelById(ctx, id),

  location: async (_p, { id }: { id?: string | null }, ctx) => {
    if (!id) {
      const all = await loadAllLocations(ctx);
      const first = all.find((l) => l.active) ?? all[0];
      return first ? locationNode(ctx, first) : null;
    }
    const l = await findLocationByGid(ctx, id);
    return l ? locationNode(ctx, l) : null;
  },

  locationsAvailableForDeliveryProfilesConnection: async (_p, args: PageArgs, ctx) => {
    const origins = (await loadAllLocations(ctx)).filter((row) => row.active && row.fulfillsOnlineOrders);
    return paginate("Location", origins, (row) => row.id, args, (row) => locationNode(ctx, row));
  },

  locations: async (_p, args: PageArgs & { includeInactive?: boolean | null; query?: string | null; sortKey?: string | null }, ctx) => {
    const rows = await matchingLocations(ctx, args);
    return paginate("Location", rows, (l) => l.id, args, (l) => locationNode(ctx, l));
  },

  fulfillment: (_p, { id }: { id: string }, ctx) => resolveNodeById(ctx, id, "Fulfillment"),
  fulfillmentOrder: (_p, { id }: { id: string }, ctx) => resolveNodeById(ctx, id, "FulfillmentOrder"),
  refund: (_p, { id }: { id: string }, ctx) => resolveNodeById(ctx, id, "Refund"),
  node: (_p, { id }: { id: string }, ctx) => resolveNodeById(ctx, id),
  nodes: async (_p, { ids }: { ids: string[] }, ctx) => {
    checkInputSize("ids", ids.length);
    return Promise.all(ids.map((id) => resolveNodeById(ctx, id)));
  },
};
