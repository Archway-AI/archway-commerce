import type { CheckoutPaymentSelection } from "../checkout/payment-methods.ts";
import type { FunctionUi } from "../functions/ui.ts";
import type { PaymentProviderId } from "../payments/port.ts";
// Drizzle models for the Archway Commerce tables in db/0001_core.sql (module `cm`, schema `base`).
// The SQL migrations are authoritative; these models mirror them for typed queries, the way base-layer's
// packages/db/src/*/schema.ts do. src/db/schema.test.ts loads the SQL into a fresh database and fails when
// a model and the migrated catalog disagree on columns (name, type, nullability), primary keys, unique
// constraints and indexes, or foreign keys (columns, target, ON DELETE action).
//
// Not exhaustively modelled or checked here:
//   * CHECK constraints (value lists, ranges, money >= 0, lowercase emails, the totals identities);
//   * the base.refuse_column_change BEFORE UPDATE triggers on the append-only tables;
//   * non-unique indexes, and the column list of `ON DELETE SET NULL (col)` (the model says plain `set null`);
//   * the `$type<...>()` unions on text columns restate a CHECK list for the compiler only. The database enforces them.
// bigint columns use mode "bigint", so money in minor units and legacy ids stay exact. Domain code turns them into strings at its boundary.
import { sql } from "drizzle-orm";
import type { MailingAddress } from "../orders/address.ts";
import {
  type AnyPgColumn,
  type PgTableExtraConfigValue,
  bigint,
  boolean,
  char,
  check,
  customType,
  date,
  doublePrecision,
  real,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const base = pgSchema("base");

/** A smart collection's rules, as stored (src/catalog/smart-collections.ts validates and compiles them). */
export type CollectionRuleSet = { appliedDisjunctively: boolean; rules: { column: string; relation: string; condition: string }[] };
export type MetafieldOwnerType = "PRODUCT" | "PRODUCTVARIANT" | "COLLECTION" | "PAGE" | "ARTICLE" | "BLOG" | "SHOP" | "LOCATION" | "ORDER" | "CUSTOMER" | "MARKET";
export type CartMetafield = { namespace: string; key: string; type: string; value: string };
export type MenuItemType = "ARTICLE" | "BLOG" | "CATALOG" | "COLLECTION" | "COLLECTIONS" | "CUSTOMER_ACCOUNT_PAGE" | "FRONTPAGE" | "HTTP" | "METAOBJECT" | "PAGE" | "PRODUCT" | "SEARCH" | "SHOP_POLICY";
export type FieldDefinition = {
  key: string; name: string; type: string; description?: string | null; required?: boolean; validations?: unknown[];
  capabilities?: { adminFilterable: { enabled: boolean } };
};

/** A cart, checkout or order attribute: Shopify's custom key/value pair. Stored as a jsonb array. */
export type Attribute = { key: string; value: string };

/** What a checkout offered for shipping: the rates (after free-shipping discounts), the place they were priced for, and the discounts that took money off them. */
export type ShippingOffer = {
  destination: { country: string; region: string | null };
  /** The countries the zone that priced this covers; empty for the rest of the world and for a shop with no zones. The order is held when the shopper's address is outside a non-empty list. */
  countries: string[];
  /** Delivery countries offered with the email box checked on this checkout's own page. */
  emailMarketingPreselectCountries?: string[];
  /** The regions ("US-CA") the offer is for, when the zone that priced it lists regions. */
  regions: string[];
  options: { id: string; title: string; kind: "flat" | "weight" | "price" | "pickup"; amountMinor: string; listMinor: string }[];
  /**
   * The shipments the shopper picks a rate for on Archway's own page (src/checkout/checkout-page.ts): one per delivery group when the cart ships
   * in two or more, or the one group when it has more rates than Stripe's form shows (SHIP-14). `options` then holds the one rate picked there
   * (for a split cart, the shipments' combined rate, with any pickup or local delivery offered beside it).
   */
  shipments?: Shipment[];
  /** The rate picked per shipment (group key -> rate id), what `options[0]` was priced from. */
  selectedShipmentRates?: DeliverySelection;
  /**
   * The shipping discounts on the selected option. A delivery discount function's (db/0886) has no discount code: `discountCodeId` is null
   * and `functionId`, `kind` and `percentOff` say what the order records.
   */
  discounts: {
    discountCodeId: string | null; code: string; title: string; amountMinor: string;
    functionId?: string; kind?: "percentage" | "fixed_amount"; percentOff?: string | null;
  }[];
};

/** The rate picked per delivery group: group key -> rate id (src/fulfillment/multi-profile.ts). */
export type DeliverySelection = Record<string, string>;

/** One shipment of a checkout: its lines (cart line ids), its rates before shipping discounts, and the one picked. */
export type Shipment = {
  groupKey: string; title: string; locationId?: string | null; profileId?: string | null; lineIds: string[];
  options: { id: string; title: string; kind: "flat" | "weight" | "price" | "pickup"; amountMinor: string }[];
  selectedRateId: string;
};

/** The address a cart's buyer asked to have it delivered to (Shopify's CartDeliveryAddressInput). Only the country decides the rates. */
export type DeliveryAddress = {
  countryCode: string;
  provinceCode?: string | null;
  address1?: string | null; address2?: string | null; city?: string | null; zip?: string | null;
  firstName?: string | null; lastName?: string | null; company?: string | null; phone?: string | null;
};

/** Stand-in for base-layer core's `base.orgs` (db/0000_scratch_core.sql). Dropped when the module moves into base-layer. */
export const orgs = base.table("orgs", {
  id: uuid("id").primaryKey(),
  name: text("name").notNull(),
});

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const tsvector = customType<{ data: string; driverData: string }>({ dataType: () => "tsvector" });
const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const xid8 = customType<{ data: string; driverData: string }>({ dataType: () => "xid8" });

type CaptureMethod = "automatic" | "manual" | "manual_on_fulfill";

export const shops = base.table(
  "cm__shops",
  {
    captureMethod: text("capture_method").$type<CaptureMethod>().notNull().default("automatic"),
    defaultPaymentProvider: text("default_payment_provider"),
    defaultPaymentAccountId: uuid("default_payment_account_id"),
    walletPaymentProvider: text("wallet_payment_provider"),
    walletPaymentAccountId: uuid("wallet_payment_account_id"),
    taxProvider: text("tax_provider").$type<"none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates">(),
    taxAccountId: uuid("tax_account_id"),
    landedCostProvider: text("landed_cost_provider").$type<"zonos">(),
    landedCostAccountId: uuid("landed_cost_account_id"),
    fraudProvider: text("fraud_provider").$type<"signifyd" | "nofraud">(),
    fraudAccountId: uuid("fraud_account_id"),
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    name: text("name").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    country: char("country", { length: 2 }).notNull().default("US"),
    backupRegion: char("backup_region", { length: 2 }),
    backupRegionVersion: integer("backup_region_version").notNull().default(1),
    storefrontTokenSha256: text("storefront_token_sha256").notNull(),
    stripeAccountId: text("stripe_account_id"),
    disabledAt: ts("disabled_at"),
    handle: text("handle"),
    privateStorefrontTokenSha256: text("private_storefront_token_sha256"),
    legacyStripeWebhook: boolean("legacy_stripe_webhook").notNull().default(false),
    flatShippingMinor: bigint("flat_shipping_minor", { mode: "bigint" }).notNull().default(0n),
    /** 'stripe_tax': checkout sessions ask Stripe to compute tax and the order records Stripe's amount. 'none': tax is zero (db/0007_pricing.sql). */
    taxMode: text("tax_mode").$type<"none" | "stripe_tax">().notNull().default("none"),
    /** db/0858: prices hold tax when the cart has no market; a market's tax_inclusive always wins. */
    pricesIncludeTax: boolean("prices_include_tax").notNull().default(false),
    nextOrderNumber: integer("next_order_number").notNull().default(1001),
    nextLegacyId: bigint("next_legacy_id", { mode: "bigint" }).notNull().default(1000000000000000n),
    createdAt: ts("created_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    staffNotificationAddresses: text("staff_notification_addresses").array().notNull().default(sql`'{}'::text[]`),
    contactEmail: text("contact_email"),
    moneyFormat: text("money_format").notNull().default("${{amount}}"),
    orderNumberFormatPrefix: text("order_number_format_prefix").notNull().default("#"),
    orderNumberFormatSuffix: text("order_number_format_suffix").notNull().default(""),
    brandSlogan: text("brand_slogan"),
    brandShortDescription: text("brand_short_description"),
    brandLogoUrl: text("brand_logo_url"),
    brandSquareLogoUrl: text("brand_square_logo_url"),
    brandCoverUrl: text("brand_cover_url"),
    /** db/0173_store_details.sql: what a merchant edits after setup (cm.shop.update). */
    email: text("email"),
    ianaTimezone: text("iana_timezone"),
    address: jsonb("address").$type<Record<string, string> | null>(),
    /** db/0287: an order whose latest risk assessment is HIGH goes on hold until a person ends the hold. */
    holdHighRiskOrders: boolean("hold_high_risk_orders").notNull().default(true),
    /** db/0490_settings_set1.sql: Shopify's Shop.unitSystem, Shop.weightUnit and the rest of Shop.currencyFormats (null: derived from moneyFormat). */
    /** The version PATCH /shop checks and bumps (db/0490); `version` moves with other shop writes. */
    detailsVersion: integer("details_version").notNull().default(1),
    unitSystem: text("unit_system").$type<"IMPERIAL_SYSTEM" | "METRIC_SYSTEM">().notNull().default("METRIC_SYSTEM"),
    weightUnit: text("weight_unit").$type<"GRAMS" | "KILOGRAMS" | "OUNCES" | "POUNDS">().notNull().default("GRAMS"),
    moneyWithCurrencyFormat: text("money_with_currency_format"),
    moneyInEmailsFormat: text("money_in_emails_format"),
    moneyWithCurrencyInEmailsFormat: text("money_with_currency_in_emails_format"),
    /** db/0844 (GR-21): the permanent app-facing domain, set once at creation and never changed (null on a row created before it: src/shop/domain.ts falls back). */
    myshopifyDomain: text("myshopify_domain"),
  },
  (t): PgTableExtraConfigValue[] => [
    primaryKey({ columns: [t.orgId] }),
    unique().on(t.storefrontTokenSha256),
    unique().on(t.stripeAccountId),
    unique().on(t.handle),
    unique().on(t.privateStorefrontTokenSha256),
    uniqueIndex("cm__shops_one_legacy_webhook").on(t.legacyStripeWebhook).where(sql`legacy_stripe_webhook`),
    foreignKey({ name: "cm_shop_default_payment_fk", columns: [t.orgId, t.defaultPaymentProvider, t.defaultPaymentAccountId], foreignColumns: [paymentAccounts.orgId, paymentAccounts.paymentProvider, paymentAccounts.id] }),
    check("cm_shop_default_payment_pair", sql`num_nonnulls(default_payment_provider, default_payment_account_id) IN (0, 2)`),
    foreignKey({ name: "cm_shop_wallet_payment_fk", columns: [t.orgId, t.walletPaymentProvider, t.walletPaymentAccountId], foreignColumns: [paymentAccounts.orgId, paymentAccounts.paymentProvider, paymentAccounts.id] }),
    check("cm_shop_wallet_payment_pair", sql`num_nonnulls(wallet_payment_provider, wallet_payment_account_id) IN (0, 2)`),
    foreignKey({ name: "cm_shop_tax_fk", columns: [t.orgId, t.taxProvider, t.taxAccountId], foreignColumns: [taxAccounts.orgId, taxAccounts.taxProvider, taxAccounts.id] }),
    check("cm_shop_tax_pair", sql`num_nonnulls(tax_provider, tax_account_id) IN (0, 2)`),
    ...landedCostRoute("cm_shop", t),
    foreignKey({ name: "cm_shop_fraud_fk", columns: [t.orgId, t.fraudProvider, t.fraudAccountId], foreignColumns: [fraudAccounts.orgId, fraudAccounts.fraudProvider, fraudAccounts.id] }),
    check("cm_shop_fraud_pair", sql`num_nonnulls(fraud_provider, fraud_account_id) IN (0, 2)`),
    check("cm_shop_fraud_provider", sql`fraud_provider IN ('signifyd', 'nofraud')`),
    uniqueIndex("cm__shops_myshopify_domain_ux").on(t.myshopifyDomain).where(sql`myshopify_domain is not null`),
  ],
);

/** A shop's order numbers and legacy ids (db/0808): a row nothing references, so taking a number locks no shop row (src/db/shop-counters.ts). */
export const shopCounters = base.table(
  "cm__shop_counters",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId, { onDelete: "cascade" }),
    nextOrderNumber: integer("next_order_number").notNull().default(1001),
    nextLegacyId: bigint("next_legacy_id", { mode: "bigint" }).notNull().default(1000000000000000n),
  },
  (t) => [primaryKey({ columns: [t.orgId] })],
);

export const shopPolicies = base.table(
  "cm__shop_policies",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    kind: text("kind").$type<"privacy" | "refund" | "shipping" | "terms_of_service" | "terms_of_sale" | "subscription" | "contact" | "legal_notice">().notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    title: text("title").notNull(),
    handle: text("handle").notNull(),
    bodyHtml: text("body_html").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.kind] }),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const catalogVersions = base.table(
  "cm__catalog_versions",
  {
    orgId: uuid("org_id").notNull(),
    pending: xid8("pending").notNull().default("0"),
    version: bigint("version", { mode: "bigint" }).notNull().default(1n),
    writer: xid8("writer").notNull().default(sql`pg_current_xact_id()`),
    domains: smallint("domains").notNull().default(15),
    catalogV: bigint("catalog_v", { mode: "bigint" }).notNull().default(1n),
    catalogWriter: xid8("catalog_writer").notNull().default("0"),
    inventoryV: bigint("inventory_v", { mode: "bigint" }).notNull().default(1n),
    inventoryWriter: xid8("inventory_writer").notNull().default("0"),
    contentV: bigint("content_v", { mode: "bigint" }).notNull().default(1n),
    contentWriter: xid8("content_writer").notNull().default("0"),
    shopPricingV: bigint("shop_pricing_v", { mode: "bigint" }).notNull().default(1n),
    shopPricingWriter: xid8("shop_pricing_writer").notNull().default("0"),
  },
  (t) => [primaryKey({ columns: [t.pending, t.orgId] })],
);

/** 32 per-shop inventory version shards for inventory-only commits (db/0879). */
export const catalogVersionShards = base.table(
  "cm__catalog_version_shards",
  {
    orgId: uuid("org_id").notNull(),
    shard: smallint("shard").notNull(),
    inventoryV: bigint("inventory_v", { mode: "bigint" }).notNull().default(0n),
    inventoryWriter: xid8("inventory_writer").notNull().default("0"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.shard] })],
);

export const taxonomyAttributes = base.table(
  "cm__taxonomy_attributes",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: text("id").notNull(),
    name: text("name").notNull(),
    values: jsonb("values").$type<{ id: string; name: string }[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
);

export const taxonomyCategories = base.table(
  "cm__taxonomy_categories",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: text("id").notNull(),
    name: text("name").notNull(),
    parentId: text("parent_id"),
    isArchived: boolean("is_archived").notNull().default(false),
    attributes: jsonb("attributes").$type<{ id: string; name: string; handle: string }[]>().notNull().default([]),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.parentId], foreignColumns: [t.orgId, t.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

export const products = base.table(
  "cm__products",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    handle: text("handle").notNull(),
    shopifyId: text("shopify_id"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    descriptionHtml: text("description_html").notNull().default(""),
    vendor: text("vendor").notNull().default(""),
    productType: text("product_type").notNull().default(""),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    status: text("status").$type<"active" | "draft" | "archived" | "unlisted">().notNull().default("active"),
    isGiftCard: boolean("is_gift_card").notNull().default(false),
    isFinalSale: boolean("is_final_sale").notNull().default(false),
    /** db/0875: when false, built-in order-level and line-level discounts exclude this product. */
    discountable: boolean("discountable").notNull().default(true),
    /** db/0883: the tax provider's product tax code (Stripe `txcd_*`, Avalara, Anrok). Null means the provider's default. */
    taxCode: text("tax_code"),
    categoryId: text("category_id"),
    combinedListingParentId: uuid("combined_listing_parent_id"),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    search: tsvector("search").notNull().default(sql`''`),
    publishedAt: ts("published_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.categoryId], foreignColumns: [taxonomyCategories.orgId, taxonomyCategories.id] }),
    foreignKey({ columns: [t.orgId, t.combinedListingParentId], foreignColumns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__products_shopify_id").on(t.orgId, t.shopifyId).where(sql`shopify_id is not null`),
    unique().on(t.orgId, t.handle),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const media = base.table(
  "cm__media",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    imageLegacyId: bigint("image_legacy_id", { mode: "bigint" }),
    productId: uuid("product_id"),
    position: integer("position").notNull().default(0),
    kind: text("kind").$type<"image" | "video" | "external_video" | "model_3d">().notNull().default("image"),
    url: text("url").notNull(),
    alt: text("alt"),
    width: integer("width"),
    height: integer("height"),
    mimeType: text("mime_type"),
    previewUrl: text("preview_url"),
    previewWidth: integer("preview_width"),
    previewHeight: integer("preview_height"),
    sources: jsonb("sources").notNull().default(sql`'[]'`),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const productOptions = base.table(
  "cm__product_options",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    productId: uuid("product_id").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.productId, t.name),
  ],
);

export const productOptionValues = base.table(
  "cm__product_option_values",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    optionId: uuid("option_id").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull(),
    swatchColor: text("swatch_color"),
    swatchMediaId: uuid("swatch_media_id"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.optionId], foreignColumns: [productOptions.orgId, productOptions.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.swatchMediaId], foreignColumns: [media.orgId, media.id] }).onDelete("set null"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.optionId, t.id),
    unique().on(t.orgId, t.optionId, t.name),
  ],
);

export const variants = base.table(
  "cm__variants",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    productId: uuid("product_id").notNull(),
    title: text("title").notNull(),
    sku: text("sku"),
    shopifyId: text("shopify_id"),
    barcode: text("barcode"),
    position: integer("position").notNull(),
    priceMinor: bigint("price_minor", { mode: "bigint" }).notNull(),
    compareAtMinor: bigint("compare_at_minor", { mode: "bigint" }),
    currency: char("currency", { length: 3 }).notNull(),
    mediaId: uuid("media_id"),
    taxable: boolean("taxable").notNull().default(true),
    requiresShipping: boolean("requires_shipping").notNull().default(true),
    weightGrams: integer("weight_grams"),
    /** db/0831: the variant's own measurements in whole millimetres, each 1 to 5000, or null (src/fulfillment/live-rates.ts packs by them). */
    lengthMm: integer("length_mm"),
    widthMm: integer("width_mm"),
    heightMm: integer("height_mm"),
    /** db/0831: the Harmonized System code for a customs declaration (4 to 12 digits, dotted groups allowed), or null. */
    hsCode: text("hs_code"),
    countryHsCodes: jsonb("country_hs_codes").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    provinceOfOrigin: text("province_of_origin"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /** db/0831: the ISO 3166 alpha-2 country the variant was made in, upper case, or null. */
    countryOfOrigin: text("country_of_origin"),
    /** db/0284: cost per item in minor units (Shopify InventoryItem.unitCost); null when not entered. */
    costMinor: bigint("cost_minor", { mode: "bigint" }),
    inventoryPolicy: text("inventory_policy").$type<"deny" | "continue">().notNull().default("deny"),
    inventoryTracked: boolean("inventory_tracked").notNull().default(true),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.mediaId], foreignColumns: [media.orgId, media.id] }).onDelete("set null"),
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("restrict"),
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__variants_shopify_id").on(t.orgId, t.shopifyId).where(sql`shopify_id is not null`),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const variantOptionValues = base.table(
  "cm__variant_option_values",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    variantId: uuid("variant_id").notNull(),
    optionId: uuid("option_id").notNull(),
    optionValueId: uuid("option_value_id").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.optionId, t.optionValueId], foreignColumns: [productOptionValues.orgId, productOptionValues.optionId, productOptionValues.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.variantId, t.optionId] }),
  ],
);

export const collections = base.table(
  "cm__collections",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    handle: text("handle").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    descriptionHtml: text("description_html").notNull().default(""),
    imageLegacyId: bigint("image_legacy_id", { mode: "bigint" }),
    imageUrl: text("image_url"),
    imageAlt: text("image_alt"),
    imageWidth: integer("image_width"),
    imageHeight: integer("image_height"),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    sortOrder: text("sort_order").$type<"manual" | "best_selling" | "title" | "price" | "created">().notNull().default("manual"),
    /** Smart collection rules; null for a manual collection. */
    ruleSet: jsonb("rule_set").$type<CollectionRuleSet | null>(),
    /** db/0172_scheduled_publishing.sql: null is published now; a future time hides the collection until it passes. */
    publishedAt: ts("published_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.handle),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const collectionProducts = base.table(
  "cm__collection_products",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    collectionId: uuid("collection_id").notNull(),
    productId: uuid("product_id").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.collectionId], foreignColumns: [collections.orgId, collections.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.collectionId, t.productId] }),
  ],
);

export const productRecommendations = base.table(
  "cm__product_recommendations",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    productId: uuid("product_id").notNull(),
    intent: text("intent").$type<"related" | "complementary">().notNull(),
    recommendedProductId: uuid("recommended_product_id").notNull(),
    position: integer("position").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.recommendedProductId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.productId, t.intent, t.recommendedProductId] }),
  ],
);

export const pages = base.table(
  "cm__pages",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    handle: text("handle").notNull(),
    title: text("title").notNull(),
    bodyHtml: text("body_html").notNull().default(""),
    bodySummary: text("body_summary").notNull().default(""),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    templateSuffix: text("template_suffix"),
    published: boolean("published").notNull().default(true),
    /** db/0172_scheduled_publishing.sql: null is published now; a future time hides a published page until it passes. */
    publishedAt: ts("published_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.handle),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const blogs = base.table(
  "cm__blogs",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    handle: text("handle").notNull(),
    title: text("title").notNull(),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    publishedAt: ts("published_at").defaultNow(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.handle),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const articles = base.table(
  "cm__articles",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    blogId: uuid("blog_id").notNull(),
    handle: text("handle").notNull(),
    title: text("title").notNull(),
    authorName: text("author_name").notNull().default(""),
    contentHtml: text("content_html").notNull().default(""),
    excerpt: text("excerpt").notNull().default(""),
    imageLegacyId: bigint("image_legacy_id", { mode: "bigint" }),
    imageUrl: text("image_url"),
    imageAlt: text("image_alt"),
    imageWidth: integer("image_width"),
    imageHeight: integer("image_height"),
    seoTitle: text("seo_title"),
    seoDescription: text("seo_description"),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    publishedAt: ts("published_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.blogId], foreignColumns: [blogs.orgId, blogs.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.blogId, t.handle),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const locations = base.table(
  "cm__locations",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    address: jsonb("address").$type<Record<string, string | null>>().notNull().default(sql`'{}'`),
    fulfillsOnlineOrders: boolean("fulfills_online_orders").notNull().default(true),
    isDefault: boolean("is_default").notNull().default(false),
    active: boolean("active").notNull().default(true),
    /** db/0605: lower is served first when an order's stock is reserved (src/fulfillment/allocation.ts). */
    fulfillmentPriority: integer("fulfillment_priority").notNull().default(100),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__locations_one_default").on(t.orgId).where(sql`is_default`),
  ],
);

export const inventoryLevels = base.table(
  "cm__inventory_levels",
  {
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    orgId: uuid("org_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    locationId: uuid("location_id").notNull(),
    onHand: integer("on_hand").notNull().default(0),
    committed: integer("committed").notNull().default(0),
    reserved: integer("reserved").notNull().default(0),
    allowOversell: boolean("allow_oversell").notNull().default(false),
    version: integer("version").notNull().default(1),
    /** Stock on its way (db/0016_bundles_inventory_reports.sql): in transit to this location or expected from a supplier. Not on hand, not sellable. */
    incoming: integer("incoming").notNull().default(0),
    /** At or under this sellable quantity the level fires `inventory_levels/low_stock` (a trigger). Null: never. */
    lowStockThreshold: integer("low_stock_threshold"),
    /** db/0603: the four unavailable states. `onHand` above stays the sellable pool; Shopify's on_hand is the pool plus these (docs/inventory-states.md). */
    damaged: integer("damaged").notNull().default(0),
    qualityControl: integer("quality_control").notNull().default(0),
    safetyStock: integer("safety_stock").notNull().default(0),
    otherUnavailable: integer("other_unavailable").notNull().default(0),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("restrict"),
    primaryKey({ columns: [t.orgId, t.variantId, t.locationId] }),
  ],
);

export type InventoryReason =
  | "seed" | "received" | "correction" | "order_placed" | "order_cancelled" | "order_fulfilled" | "restock"
  | "cycle_count_available" | "damaged" | "movement_created" | "movement_updated" | "movement_received" | "movement_canceled" | "other"
  | "promotion" | "quality_control" | "reservation_created" | "reservation_deleted" | "reservation_updated" | "safety_stock" | "shrinkage";

export const inventoryAdjustments = base.table(
  "cm__inventory_adjustments",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    variantId: uuid("variant_id").notNull(),
    locationId: uuid("location_id").notNull(),
    onHandDelta: integer("on_hand_delta").notNull().default(0),
    committedDelta: integer("committed_delta").notNull().default(0),
    reason: text("reason").$type<InventoryReason>().notNull(),
    refType: text("ref_type"),
    refId: uuid("ref_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    incomingDelta: integer("incoming_delta").notNull().default(0),
    note: text("note"),
    /** db/0603: who made the change (the governance requester's display), the document it refers to, and, for a change to an unavailable state, which one and by how much. */
    actor: text("actor"),
    referenceUri: text("reference_uri"),
    unavailableName: text("unavailable_name").$type<"damaged" | "quality_control" | "safety_stock" | "other_unavailable">(),
    unavailableDelta: integer("unavailable_delta"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.variantId, t.locationId], foreignColumns: [inventoryLevels.orgId, inventoryLevels.variantId, inventoryLevels.locationId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__inventory_adjustments_once").on(t.orgId, t.reason, t.refType, t.refId, t.variantId, t.locationId).where(sql`(ref_id IS NOT NULL)`),
  ],
);

/** A bundle variant is made of component variants (db/0016_bundles_inventory_reports.sql). Shopify's ProductVariantComponent. */
export const bundleComponents = base.table(
  "cm__bundle_components",
  {
    orgId: uuid("org_id").notNull(),
    bundleVariantId: uuid("bundle_variant_id").notNull(),
    componentVariantId: uuid("component_variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.bundleVariantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.componentVariantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("restrict"),
    primaryKey({ columns: [t.orgId, t.bundleVariantId, t.componentVariantId] }),
  ],
);

export type TransferStatus = "draft" | "in_transit" | "in_progress" | "transferred" | "canceled";
export const inventoryTransfers = base.table(
  "cm__inventory_transfers",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    number: integer("number").notNull(),
    status: text("status").$type<TransferStatus>().notNull().default("draft"),
    readyAt: ts("ready_at"),
    originLocationId: uuid("origin_location_id").notNull(),
    destinationLocationId: uuid("destination_location_id").notNull(),
    referenceName: text("reference_name"),
    note: text("note"),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    dateCreated: ts("date_created").notNull().defaultNow(),
    shippedAt: ts("shipped_at"),
    completedAt: ts("completed_at"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.originLocationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ columns: [t.orgId, t.destinationLocationId], foreignColumns: [locations.orgId, locations.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.number),
  ],
);

export const inventoryTransferLines = base.table(
  "cm__inventory_transfer_lines",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    transferId: uuid("transfer_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    shippedQuantity: integer("shipped_quantity").notNull().default(0),
    receivedQuantity: integer("received_quantity").notNull().default(0),
    rejectedQuantity: integer("rejected_quantity").notNull().default(0),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.transferId], foreignColumns: [inventoryTransfers.orgId, inventoryTransfers.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("restrict"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.transferId, t.variantId),
  ],
);

export type InventoryShipmentStatus = "DRAFT" | "IN_TRANSIT" | "PARTIALLY_RECEIVED" | "RECEIVED" | "CANCELED";
/** db/0896: one shipment of an inventory transfer (Shopify's InventoryShipment), with its own tracking. */
export const inventoryShipments = base.table(
  "cm__inventory_shipments",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    transferId: uuid("transfer_id").notNull(),
    version: integer("version").notNull().default(1),
    barcode: text("barcode"),
    status: text("status").$type<InventoryShipmentStatus>().notNull().default("DRAFT"),
    trackingNumber: text("tracking_number"),
    trackingCompany: text("tracking_company"),
    trackingUrl: text("tracking_url"),
    estimatedArrivalAt: ts("estimated_arrival_at"),
    shippedAt: ts("shipped_at"),
    receivedAt: ts("received_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.transferId], foreignColumns: [inventoryTransfers.orgId, inventoryTransfers.id] }).onDelete("cascade"),
    uniqueIndex("cm__inventory_shipments_barcode_ux").on(t.orgId, t.barcode).where(sql`${t.barcode} is not null`),
    index("cm__inventory_shipments_transfer_ix").on(t.orgId, t.transferId, t.createdAt),
  ],
);

/** db/0896: what one variant of a shipment carries and how much of it was received as accepted, rejected, damaged or held for quality control. */
export const inventoryShipmentLines = base.table(
  "cm__inventory_shipment_lines",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    shipmentId: uuid("shipment_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    acceptedQuantity: integer("accepted_quantity").notNull().default(0),
    rejectedQuantity: integer("rejected_quantity").notNull().default(0),
    damagedQuantity: integer("damaged_quantity").notNull().default(0),
    qualityControlQuantity: integer("quality_control_quantity").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.shipmentId], foreignColumns: [inventoryShipments.orgId, inventoryShipments.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("restrict"),
    unique().on(t.orgId, t.shipmentId, t.variantId),
  ],
);

export type PurchaseOrderStatus = "draft" | "ordered" | "partially_received" | "received" | "closed";
/** db/0604: an order to one supplier for one destination location. The supplier is three columns of the order. Money is in `currency`, in minor units. */
export const purchaseOrders = base.table(
  "cm__purchase_orders",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    number: integer("number").notNull(),
    status: text("status").$type<PurchaseOrderStatus>().notNull().default("draft"),
    supplierName: text("supplier_name").notNull(),
    supplierEmail: text("supplier_email"),
    supplierPhone: text("supplier_phone"),
    destinationLocationId: uuid("destination_location_id").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    referenceNumber: text("reference_number"),
    paymentTerms: text("payment_terms"),
    expectedDate: date("expected_date", { mode: "string" }),
    note: text("note"),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    orderedAt: ts("ordered_at"),
    closedAt: ts("closed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.destinationLocationId], foreignColumns: [locations.orgId, locations.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.number),
  ],
);

export const purchaseOrderLines = base.table(
  "cm__purchase_order_lines",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    purchaseOrderId: uuid("purchase_order_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    unitCostMinor: bigint("unit_cost_minor", { mode: "bigint" }).notNull(),
    receivedQuantity: integer("received_quantity").notNull().default(0),
    rejectedQuantity: integer("rejected_quantity").notNull().default(0),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.purchaseOrderId], foreignColumns: [purchaseOrders.orgId, purchaseOrders.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("restrict"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.purchaseOrderId, t.variantId),
  ],
);

export const customers = base.table(
  "cm__customers",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    email: text("email").notNull(),
    shopifyId: text("shopify_id"),
    smsMarketingConsent: jsonb("sms_marketing_consent").$type<{ marketingState: string; consentUpdatedAt: string | null }>(),
    firstName: text("first_name"),
    lastName: text("last_name"),
    phone: text("phone"),
    acceptsMarketing: boolean("accepts_marketing").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    note: text("note"),
    taxExempt: boolean("tax_exempt").notNull().default(false),
    // db/0008_customers.sql
    emailVerifiedAt: ts("email_verified_at"),
    marketingConsentSource: text("marketing_consent_source"),
    marketingConsentAt: ts("marketing_consent_at"),
    redactedAt: ts("redacted_at"),
    // db/0608_customer_profile.sql
    locale: text("locale"),
    // db/0609_sms_consent.sql
    smsMarketingState: text("sms_marketing_state").$type<"not_subscribed" | "pending" | "subscribed" | "unsubscribed">().notNull().default("not_subscribed"),
    smsOptInLevel: text("sms_opt_in_level"),
    smsConsentSource: text("sms_consent_source"),
    smsConsentAt: ts("sms_consent_at"),
    // db/0610_tax_exemptions.sql
    taxExemptions: text("tax_exemptions").array().notNull().default(sql`'{}'`),
    // db/0611_account_invites.sql
    accountInvitedAt: ts("account_invited_at"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__customers_shopify_id").on(t.orgId, t.shopifyId).where(sql`shopify_id is not null`),
    unique().on(t.orgId, t.email),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const savedSearches = base.table(
  "cm__saved_searches",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    legacyId: bigint("legacy_id", { mode: "bigint" }).generatedByDefaultAsIdentity(),
    name: text("name").notNull(),
    resourceType: text("resource_type").notNull(),
    query: text("query").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    unique().on(t.orgId, t.legacyId),
    index("cm__saved_searches_resource").on(t.orgId, t.resourceType, t.legacyId),
  ],
);

export const customerSegments = base.table(
  "cm__customer_segments",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    legacyId: bigint("legacy_id", { mode: "bigint" }).generatedByDefaultAsIdentity(),
    name: text("name").notNull(),
    description: text("description"),
    queryAst: jsonb("query_ast").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    unique().on(t.orgId, t.legacyId),
    uniqueIndex("cm__customer_segments_org_name").on(t.orgId, sql`lower(${t.name})`),
  ],
);

export type DiscountKind = "percentage" | "fixed_amount" | "buy_x_get_y" | "free_shipping";
export type DiscountScope = "all" | "products" | "collections";

/** Every discount: a code (method 'code') or an automatic one (no code). The table keeps its first name; db/0007_pricing.sql widened it. */
export const discountCodes = base.table(
  "cm__discount_codes",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    code: text("code"),
    title: text("title"),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    method: text("method").$type<"code" | "automatic">().notNull().default("code"),
    kind: text("kind").$type<DiscountKind>().notNull(),
    class: text("class").$type<"product" | "order" | "shipping">().notNull().default("order"),
    combinesWithProduct: boolean("combines_with_product").notNull().default(true),
    combinesWithOrder: boolean("combines_with_order").notNull().default(true),
    combinesWithShipping: boolean("combines_with_shipping").notNull().default(true),
    percentOff: numeric("percent_off", { precision: 5, scale: 2 }),
    amountOffMinor: bigint("amount_off_minor", { mode: "bigint" }),
    currency: char("currency", { length: 3 }),
    minSubtotalMinor: bigint("min_subtotal_minor", { mode: "bigint" }).notNull().default(0n),
    minQuantity: integer("min_quantity").notNull().default(0),
    appliesTo: text("applies_to").$type<DiscountScope>().notNull().default("all"),
    productIds: uuid("product_ids").array().notNull().default(sql`'{}'`),
    collectionIds: uuid("collection_ids").array().notNull().default(sql`'{}'`),
    customerIds: uuid("customer_ids").array().notNull().default(sql`'{}'`),
    oncePerCustomer: boolean("once_per_customer").notNull().default(false),
    buyQuantity: integer("buy_quantity"),
    getQuantity: integer("get_quantity"),
    getAppliesTo: text("get_applies_to").$type<DiscountScope>().notNull().default("all"),
    getProductIds: uuid("get_product_ids").array().notNull().default(sql`'{}'`),
    getCollectionIds: uuid("get_collection_ids").array().notNull().default(sql`'{}'`),
    maxShippingMinor: bigint("max_shipping_minor", { mode: "bigint" }),
    /** Free shipping only: the countries it covers; empty is every country (db/0709). */
    countries: text("countries").array().notNull().default(sql`'{}'`),
    startsAt: ts("starts_at").notNull().defaultNow(),
    endsAt: ts("ends_at"),
    usageLimit: integer("usage_limit"),
    usedCount: integer("used_count").notNull().default(0),
    active: boolean("active").notNull().default(true),
    version: integer("version").notNull().default(1),
    /** db/0742: Shopify's recurringCycleLimit, the billing cycles the code discounts on a subscription (0: every cycle). Null: not set. */
    recurringCycleLimit: integer("recurring_cycle_limit"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.code),
  ],
);

/** Sharded usage counter buckets for uncapped first-code discounts (db/0878). Total uses = cm__discount_codes.used_count + sum(used_count). */
export const discountCodeUseShards = base.table(
  "cm__discount_code_use_shards",
  {
    orgId: uuid("org_id").notNull(),
    discountId: uuid("discount_id").notNull(),
    shard: smallint("shard").notNull(),
    usedCount: integer("used_count").notNull().default(0),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.discountId], foreignColumns: [discountCodes.orgId, discountCodes.id] }),
    primaryKey({ columns: [t.orgId, t.discountId, t.shard] }),
  ],
);

/** A private file attached to a variant for digital delivery (db/0890). The bytes live in the media storage under `storageKey`, never at a public URL. */
export const digitalAssets = base.table(
  "cm__digital_assets",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    variantId: uuid("variant_id").notNull(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    storageKey: text("storage_key").notNull(),
    sha256: text("sha256").notNull(),
    maxDownloads: integer("max_downloads"),
    linkTtlDays: integer("link_ttl_days").default(30),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("cascade"),
    index("cm__digital_assets_variant").on(t.orgId, t.variantId, t.createdAt),
  ],
);

/** What a paid order line owes the buyer for one digital asset (db/0890). Only the sha256 of the download token is stored. */
export const digitalDownloadGrants = base.table(
  "cm__digital_download_grants",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    orderLineId: uuid("order_line_id").notNull(),
    assetId: uuid("asset_id").notNull(),
    tokenSha256: text("token_sha256").notNull(),
    downloadCount: integer("download_count").notNull().default(0),
    maxDownloads: integer("max_downloads"),
    expiresAt: ts("expires_at"),
    revokedAt: ts("revoked_at"),
    lastDownloadedAt: ts("last_downloaded_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.tokenSha256),
    unique().on(t.orgId, t.orderLineId, t.assetId),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.orderLineId], foreignColumns: [orderLines.orgId, orderLines.id] }),
    foreignKey({ columns: [t.orgId, t.assetId], foreignColumns: [digitalAssets.orgId, digitalAssets.id] }).onDelete("cascade"),
    index("cm__digital_download_grants_order").on(t.orgId, t.orderId),
  ],
);

/** One code's result in a bulk add (db/0738): the redeem code made, or why the code was refused. */
export type BulkCodeResult = { code: string; redeemCodeId: string | null; errors: { field: string[] | null; message: string; code: string | null }[] };

/** A code discount's codes beyond its first (db/0738), Shopify's DiscountRedeemCode. `usedCount` is this code's uses; the discount's limit applies to each code. */
export const discountRedeemCodes = base.table(
  "cm__discount_redeem_codes",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    discountId: uuid("discount_id").notNull(),
    code: text("code").notNull(),
    usedCount: integer("used_count").notNull().default(0),
    bulkCreationId: uuid("bulk_creation_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.discountId], foreignColumns: [discountCodes.orgId, discountCodes.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.code),
    index("cm__discount_redeem_codes_discount_ix").on(t.orgId, t.discountId, t.id),
  ],
);

/** One bulk add of codes (db/0738), Shopify's DiscountRedeemCodeBulkCreation. */
export const discountRedeemCodeBulkCreations = base.table(
  "cm__discount_redeem_code_bulk_creations",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    discountId: uuid("discount_id").notNull(),
    codesCount: integer("codes_count").notNull(),
    importedCount: integer("imported_count").notNull(),
    failedCount: integer("failed_count").notNull(),
    done: boolean("done").notNull(),
    codes: jsonb("codes").$type<BulkCodeResult[]>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.discountId], foreignColumns: [discountCodes.orgId, discountCodes.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
    index("cm__discount_redeem_code_bulk_creations_discount_ix").on(t.orgId, t.discountId),
  ],
);

export const shippingZones = base.table(
  "cm__shipping_zones",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    countries: text("countries").array().notNull(),
    regions: text("regions").array().notNull().default(sql`'{}'`),
    active: boolean("active").notNull().default(true),
    version: integer("version").notNull().default(1),
    /** db/0831: the shipping profile the zone prices; null is the shop's general profile (every zone made before profiles). */
    profileId: uuid("profile_id"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ name: "cm__shipping_zones_profile_fk", columns: [t.orgId, t.profileId], foreignColumns: [shippingProfiles.orgId, shippingProfiles.id] }).onDelete("cascade"),
    index("cm__shipping_zones_profile_idx").on(t.orgId, t.profileId).where(sql`profile_id is not null`),
  ],
);

/** db/0831: Shopify's DeliveryProfile. Products in none ship with the general profile; the row marked is_default (at most one) names it. */
export const shippingProfiles = base.table(
  "cm__shipping_profiles",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.name),
    uniqueIndex("cm__shipping_profiles_one_default").on(t.orgId).where(sql`is_default = true`),
  ],
);

/** db/0831: the custom profile a product ships with; a product is in at most one. */
export const shippingProfileProducts = base.table(
  "cm__shipping_profile_products",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    profileId: uuid("profile_id").notNull(),
    productId: uuid("product_id").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.productId] }),
    foreignKey({ name: "cm__shipping_profile_products_profile_fk", columns: [t.orgId, t.profileId], foreignColumns: [shippingProfiles.orgId, shippingProfiles.id] }).onDelete("cascade"),
    foreignKey({ name: "cm__shipping_profile_products_product_fk", columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
    index("cm__shipping_profile_products_profile_idx").on(t.orgId, t.profileId),
  ],
);

export type PackageKind = "box" | "envelope" | "soft_package";
/** db/0831: the shop's packages. The default one is what checkout packs a live-rate parcel in (src/fulfillment/live-rates.ts). */
export const packages = base.table(
  "cm__packages",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<PackageKind>().notNull().default("box"),
    lengthMm: integer("length_mm").notNull(),
    widthMm: integer("width_mm").notNull(),
    heightMm: integer("height_mm").notNull(),
    emptyWeightGrams: integer("empty_weight_grams").notNull().default(0),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.name),
    uniqueIndex("cm__packages_one_default").on(t.orgId).where(sql`is_default = true`),
  ],
);

export const shippingRates = base.table(
  "cm__shipping_rates",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    zoneId: uuid("zone_id"),
    name: text("name").notNull(),
    kind: text("kind").$type<"flat" | "weight" | "price" | "pickup">().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    minWeightGrams: integer("min_weight_grams"),
    maxWeightGrams: integer("max_weight_grams"),
    minSubtotalMinor: bigint("min_subtotal_minor", { mode: "bigint" }),
    maxSubtotalMinor: bigint("max_subtotal_minor", { mode: "bigint" }),
    freeOverMinor: bigint("free_over_minor", { mode: "bigint" }),
    position: integer("position").notNull().default(0),
    active: boolean("active").notNull().default(true),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.zoneId], foreignColumns: [shippingZones.orgId, shippingZones.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

export const scheduledPrices = base.table(
  "cm__scheduled_prices",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    variantId: uuid("variant_id").notNull(),
    priceMinor: bigint("price_minor", { mode: "bigint" }).notNull(),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at"),
    note: text("note"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

// Markets (db/0283_markets.sql): where the shop sells, in what currency, and at what prices.
export const markets = base.table(
  "cm__markets",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    handle: text("handle").notNull(),
    name: text("name").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    enabled: boolean("enabled").notNull().default(true),
    currency: char("currency", { length: 3 }).notNull(),
    languages: text("languages").array().notNull().default(sql`'{EN}'`),
    defaultLanguage: text("default_language").notNull().default("EN"),
    /** Basis points added to converted prices; fixed prices are not adjusted. */
    priceAdjustmentBp: integer("price_adjustment_bp").notNull().default(0),
    rounding: text("rounding").$type<"none" | "ends_99" | "ends_95" | "whole_unit">().notNull().default("none"),
    taxInclusive: boolean("tax_inclusive").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.handle),
    unique().on(t.orgId, t.id, t.currency),
    uniqueIndex("cm__markets_one_primary_ux").on(t.orgId).where(sql`is_primary`),
  ],
);

export const marketCountries = base.table(
  "cm__market_countries",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    country: char("country", { length: 2 }).notNull(),
    marketId: uuid("market_id").notNull(),
    createdAt: ts("created_at").defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.country] }),
    foreignKey({ columns: [t.orgId, t.marketId], foreignColumns: [markets.orgId, markets.id] }).onDelete("cascade"),
  ],
);

export const marketPrices = base.table(
  "cm__market_prices",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    marketId: uuid("market_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    priceMinor: bigint("price_minor", { mode: "bigint" }).notNull(),
    compareAtMinor: bigint("compare_at_minor", { mode: "bigint" }),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.marketId, t.variantId] }),
    foreignKey({ columns: [t.orgId, t.marketId], foreignColumns: [markets.orgId, markets.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("cascade"),
  ],
);

/** `rate` is units of `quoteCurrency` per unit of `baseCurrency`; a pair's current rate is its newest row by `fetchedAt`. */
export const exchangeRates = base.table(
  "cm__exchange_rates",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    baseCurrency: char("base_currency", { length: 3 }).notNull(),
    quoteCurrency: char("quote_currency", { length: 3 }).notNull(),
    rate: numeric("rate", { precision: 20, scale: 10 }).notNull(),
    source: text("source").notNull(),
    fetchedAt: ts("fetched_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.baseCurrency, t.quoteCurrency, t.fetchedAt),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const carts = base.table(
  "cm__carts",
  {
    completionAttemptSha256: text("completion_attempt_sha256"),
    freePaymentVersion: integer("free_payment_version"),
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    token: text("token").notNull(),
    keySha256: text("key_sha256").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    buyerEmail: text("buyer_email"),
    // Set by a trigger (db/0622) when buyer_email is written or changed: when, and who held the address then. Never written by the app.
    emailHolderId: uuid("email_holder_id"),
    emailWrittenAt: timestamp("email_written_at", { withTimezone: true }),
    buyerPhone: text("buyer_phone"),
    buyerCountry: char("buyer_country", { length: 2 }),
    verifiedCustomerId: uuid("verified_customer_id"),
    verifiedSessionId: uuid("verified_session_id"),
    note: text("note"),
    attributes: jsonb("attributes").$type<Attribute[]>().notNull().default(sql`'[]'`),
    cartMetafields: jsonb("cart_metafields").$type<CartMetafield[]>().notNull().default(sql`'[]'`),
    /** db/0893: the rate picked per delivery group (cartSelectedDeliveryOptionsUpdate). Null: each group's cheapest. */
    selectedDeliveryOptions: jsonb("selected_delivery_options").$type<DeliverySelection | null>(),
    discountCodes: text("discount_codes").array().notNull().default(sql`'{}'`),
    /** Ordered gift card application keys. Migration 0627 preserves the original column name. */
    giftCardKeys: uuid("gift_card_ids").array().notNull().default(sql`'{}'`),
    useStoreCredit: boolean("use_store_credit").notNull().default(false),
    billingAddress: jsonb("billing_address").$type<MailingAddress | null>(),
    deliveryAddressId: uuid("delivery_address_id"),
    deliveryAddress: jsonb("delivery_address").$type<DeliveryAddress | null>(),
    status: text("status").$type<"open" | "checking_out" | "completed">().notNull().default("open"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    /** db/0283_markets.sql: the market the cart prices in; `currency` is that market's currency. Null: the shop's own. */
    marketId: uuid("market_id"),
    /** db/0875: optional redirect URLs and session expiry for server-to-server checkout sessions. */
    successUrl: text("success_url"),
    cancelUrl: text("cancel_url"),
    expiresAt: ts("expires_at"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.verifiedCustomerId], foreignColumns: [customers.orgId, customers.id] }),
    foreignKey({ columns: [t.orgId, t.marketId], foreignColumns: [markets.orgId, markets.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.token),
    uniqueIndex("cm__carts_completion_attempt").on(t.orgId, t.completionAttemptSha256).where(sql`(completion_attempt_sha256 IS NOT NULL)`),
  ],
);

export const cartLines = base.table(
  "cm__cart_lines",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    cartId: uuid("cart_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    attributes: jsonb("attributes").$type<Attribute[]>().notNull().default(sql`'[]'`),
    position: integer("position").notNull(),
    /** The selling plan the line is bought on (db/0012_subscriptions.sql); null for a one-time purchase. */
    sellingPlanId: uuid("selling_plan_id"),
    /** db/0875: per-line discountability flag (strictly monotonic with products.discountable). */
    discountable: boolean("discountable").notNull().default(true),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.cartId], foreignColumns: [carts.orgId, carts.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }),
    foreignKey({ columns: [t.orgId, t.sellingPlanId], foreignColumns: [sellingPlans.orgId, sellingPlans.id] }).onDelete("set null"),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

export const checkouts = base.table(
  "cm__checkouts",
  {
    captureMethod: text("capture_method").$type<CaptureMethod>().notNull().default("automatic"),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    checkoutHandle: text("checkout_handle"),
    paymentSelection: jsonb("payment_methods").$type<CheckoutPaymentSelection>(),
    providerSessionId: text("provider_session_id"),
    providerPaymentId: text("provider_payment_id"),
    taxProvider: text("tax_provider").$type<"none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates">(),
    taxAccountId: uuid("tax_account_id"),
    taxQuoteSnapshotId: uuid("tax_quote_snapshot_id"),
    billingEngine: text("billing_engine"),
    landedCostProvider: text("landed_cost_provider").$type<"zonos">(),
    landedCostAccountId: uuid("landed_cost_account_id"),
    landedCostQuoteId: uuid("landed_cost_quote_id"),
    landedCostMode: text("landed_cost_mode").$type<"ddp" | "dap">(),
    dutyMinor: bigint("duty_minor", { mode: "bigint" }).notNull().default(0n),
    importTaxMinor: bigint("import_tax_minor", { mode: "bigint" }).notNull().default(0n),
    customsFeeMinor: bigint("customs_fee_minor", { mode: "bigint" }).notNull().default(0n),
    fraudProvider: text("fraud_provider").$type<"signifyd" | "nofraud">(),
    fraudAccountId: uuid("fraud_account_id"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    cartId: uuid("cart_id").notNull(),
    cartVersion: integer("cart_version").notNull(),
    checkoutExperiments: jsonb("checkout_experiments").$type<Record<string, string>>().notNull().default(sql`'{}'`),
    stripeSessionId: text("stripe_session_id"),
    giftCardMinor: bigint("gift_card_minor", { mode: "bigint" }).notNull().default(0n),
    taxCalculationId: text("tax_calculation_id"),
    taxTransactionId: text("tax_transaction_id"),
    giftDeliveryAddress: jsonb("gift_delivery_address").$type<DeliveryAddress | null>(),
    status: text("status").$type<"open" | "completed" | "expired">().notNull().default("open"),
    currency: char("currency", { length: 3 }).notNull(),
    subtotalMinor: bigint("subtotal_minor", { mode: "bigint" }).notNull(),
    discountMinor: bigint("discount_minor", { mode: "bigint" }).notNull().default(0n),
    shippingMinor: bigint("shipping_minor", { mode: "bigint" }),
    shippingTaxMinor: bigint("shipping_tax_minor", { mode: "bigint" }),
    taxMinor: bigint("tax_minor", { mode: "bigint" }),
    totalMinor: bigint("total_minor", { mode: "bigint" }),
    discountCodes: text("discount_codes").array().notNull().default(sql`'{}'`),
    note: text("note"),
    attributes: jsonb("attributes").$type<Attribute[]>().notNull().default(sql`'[]'`),
    lines: jsonb("lines").notNull(),
    expiresAt: ts("expires_at").notNull(),
    /** Set when the cart was paid by another checkout: this one's Stripe session must be ended. It stays open, holding its stock, until Stripe confirms. */
    closeRequestedAt: ts("close_requested_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    /** The sweeper skips this checkout until then: its Stripe state could not be established on the last look (db/0005_sweep_retry.sql). */
    sweepRetryAt: ts("sweep_retry_at"),
    /** The shipping this checkout offered. The order accepts Stripe's shipping amount only when it is one of them. */
    shippingOptions: jsonb("shipping_options").$type<ShippingOffer | null>(),
    taxExemptCustomerId: uuid("tax_exempt_customer_id"),
    /** 'stripe_tax': the session asked Stripe to compute tax, so the order takes the tax amount from the session. */
    taxMode: text("tax_mode").$type<"none" | "stripe_tax">().notNull().default("none"),
    /** payment: a one-time Stripe session. subscription: a session in subscription mode. recurring: the bookkeeping checkout behind a renewal's order (db/0012_subscriptions.sql). */
    mode: text("mode").$type<"payment" | "subscription" | "recurring">().notNull().default("payment"),
    /** Agent channel that originated this checkout (db/0704_agent_checkout.sql). Null for storefront web checkouts. */
    agentSource: text("agent_source").$type<"ucp" | "acp">(),
    agentProfileUrl: text("agent_profile_url"),
    /** db/0283_markets.sql: what this checkout priced at, frozen when it started. `exchangeRate` is units of `currency` per unit of `shopCurrency`. */
    marketId: uuid("market_id"),
    shopCurrency: char("shop_currency", { length: 3 }),
    exchangeRate: numeric("exchange_rate", { precision: 20, scale: 10 }).notNull().default("1"),
    rateSource: text("rate_source"),
    rateFetchedAt: ts("rate_fetched_at"),
    taxesIncluded: boolean("taxes_included").notNull().default(false),
    tipMinor: bigint("tip_minor", { mode: "bigint" }).notNull().default(0n),
    storeCreditMinor: bigint("store_credit_minor", { mode: "bigint" }).notNull().default(0n),
    storeCreditCustomerId: uuid("store_credit_customer_id"),
  },
  // Annotated: checkouts and landed-cost quotes point at each other, which TypeScript cannot infer.
  (t): PgTableExtraConfigValue[] => [
    check("cm__checkouts_tip_minor_ck", sql`tip_minor >= 0`),
    check("cm__checkouts_store_credit_minor_ck", sql`store_credit_minor >= 0`),
    foreignKey({ name: "cm__checkouts_store_credit_customer_fk", columns: [t.orgId, t.storeCreditCustomerId], foreignColumns: [customers.orgId, customers.id] }),
    check("cm_checkouts_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    foreignKey({ name: "cm_checkout_fraud_fk", columns: [t.orgId, t.fraudProvider, t.fraudAccountId], foreignColumns: [fraudAccounts.orgId, fraudAccounts.fraudProvider, fraudAccounts.id] }),
    check("cm_checkout_fraud_pair", sql`num_nonnulls(fraud_provider, fraud_account_id) IN (0, 2)`),
    check("cm_checkout_fraud_provider", sql`fraud_provider IN ('signifyd', 'nofraud')`),
    foreignKey({ columns: [t.orgId, t.cartId], foreignColumns: [carts.orgId, carts.id] }),
    foreignKey({ columns: [t.orgId, t.marketId], foreignColumns: [markets.orgId, markets.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.taxExemptCustomerId], foreignColumns: [customers.orgId, customers.id] }),
    unique().on(t.stripeSessionId),
    uniqueIndex("cm__checkouts_one_open_per_cart").on(t.orgId, t.cartId).where(sql`(status = 'open'::text)`),
    uniqueIndex("cm__checkouts_handle_ux").on(t.checkoutHandle)
      .where(sql`checkout_handle IS NOT NULL`),
    uniqueIndex("cm__checkouts_provider_session_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerSessionId)
      .where(sql`provider_session_id IS NOT NULL`),
    ...paymentRoute("cm_checkout", t),
    ...landedCostRoute("cm_checkout", t),
    check("cm_checkout_landed_cost_mode", sql`landed_cost_mode IS NULL OR landed_cost_mode IN ('ddp', 'dap')`),
    check("cm_checkout_landed_cost_nonneg", sql`duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0`),
    check("cm_checkout_landed_cost_partition", sql`(landed_cost_mode = 'ddp') IS NOT TRUE OR (coalesce(tax_minor, 0) = 0 AND tax_mode = 'none')`),
    check("cm_checkout_landed_cost_zero_unless_ddp", sql`(landed_cost_mode = 'ddp') IS TRUE OR (duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)`),
    foreignKey({ name: "cm_checkout_landed_cost_quote_fk", columns: [t.orgId, t.landedCostQuoteId, t.id], foreignColumns: [landedCostQuotes.orgId, landedCostQuotes.id, landedCostQuotes.checkoutId] }),
    check("cm_checkout_ddp_quoted", sql`(landed_cost_mode = 'ddp' AND status <> 'open') IS NOT TRUE OR landed_cost_quote_id IS NOT NULL`),
  ],
);

export const inventoryReservations = base.table(
  "cm__inventory_reservations",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    checkoutId: uuid("checkout_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    locationId: uuid("location_id").notNull(),
    quantity: integer("quantity").notNull(),
    status: text("status").$type<"active" | "consumed" | "released">().notNull().default("active"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }),
    foreignKey({ columns: [t.orgId, t.variantId, t.locationId], foreignColumns: [inventoryLevels.orgId, inventoryLevels.variantId, inventoryLevels.locationId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.checkoutId, t.variantId, t.locationId),
  ],
);

export type ManualPaymentTerms = {
  id: string;
  templateId: number;
  createdAt: string;
  updatedAt: string;
  issuedAt: string | null;
  dueAt: string | null;
  completedAt: string | null;
};

export const orders = base.table(
  "cm__orders",
  {
    captureMethod: text("capture_method").$type<CaptureMethod>().notNull().default("automatic"),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerAmountTotalMinor: bigint("provider_amount_total_minor", { mode: "bigint" }),
    providerSessionId: text("provider_session_id"),
    providerPaymentId: text("provider_payment_id"),
    providerChargeId: text("provider_charge_id"),
    providerInvoiceId: text("provider_invoice_id"),
    mitClaimId: uuid("mit_claim_id"),
    taxProvider: text("tax_provider").$type<"none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates">(),
    taxAccountId: uuid("tax_account_id"),
    landedCostProvider: text("landed_cost_provider").$type<"zonos">(),
    landedCostAccountId: uuid("landed_cost_account_id"),
    landedCostQuoteId: uuid("landed_cost_quote_id"),
    landedCostMode: text("landed_cost_mode").$type<"ddp" | "dap">(),
    dutyMinor: bigint("duty_minor", { mode: "bigint" }).notNull().default(0n),
    importTaxMinor: bigint("import_tax_minor", { mode: "bigint" }).notNull().default(0n),
    customsFeeMinor: bigint("customs_fee_minor", { mode: "bigint" }).notNull().default(0n),
    landedCostOrderRef: text("landed_cost_order_ref"),
    landedCostGuaranteed: boolean("landed_cost_guaranteed").notNull().default(false),
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    number: integer("number").notNull(),
    /** Signed into every order-status link; raising it ends the links already sent for this order (db/0029). */
    statusLinkEpoch: integer("status_link_epoch").notNull().default(0),
    displayName: text("display_name"),
    /** Null for an order made by completing a draft: it was never a cart's checkout. */
    checkoutId: uuid("checkout_id"),
    checkoutExperiments: jsonb("checkout_experiments").$type<Record<string, string>>().notNull().default(sql`'{}'`),
    /** Null only for an order whose paid session carried no email (db/0033). */
    customerId: uuid("customer_id"),
    email: text("email"),
    phone: text("phone"),
    currency: char("currency", { length: 3 }).notNull(),
    subtotalMinor: bigint("subtotal_minor", { mode: "bigint" }).notNull(),
    discountMinor: bigint("discount_minor", { mode: "bigint" }).notNull().default(0n),
    shippingMinor: bigint("shipping_minor", { mode: "bigint" }).notNull().default(0n),
    shippingTaxMinor: bigint("shipping_tax_minor", { mode: "bigint" }),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull().default(0n),
    totalMinor: bigint("total_minor", { mode: "bigint" }).notNull(),
    manualPaymentTerms: jsonb("manual_payment_terms").$type<ManualPaymentTerms>(),
    manualPayment: boolean("manual_payment").notNull().default(false),
    manualTaxSaleMinor: bigint("manual_tax_sale_minor", { mode: "bigint" }),
    manualPaidEditMinor: bigint("manual_paid_edit_minor", { mode: "bigint" }).notNull().default(0n),
    /** db/0719: what the order's exchange charges collected (cm__return_settlements that succeeded). In capturedMinor and in the current total. */
    exchangePaidMinor: bigint("exchange_paid_minor", { mode: "bigint" }).notNull().default(0n),
    stripeAmountTotalMinor: bigint("stripe_amount_total_minor", { mode: "bigint" }),
    authorizedMinor: bigint("authorized_minor", { mode: "bigint" }).notNull().default(0n),
    authorizationExpiresAt: ts("authorization_expires_at"),
    capturedMinor: bigint("captured_minor", { mode: "bigint" }).notNull().default(0n),
    refundedMinor: bigint("refunded_minor", { mode: "bigint" }).notNull().default(0n),
    financialStatus: text("financial_status").$type<FinancialStatus>().notNull(),
    fulfillmentStatus: text("fulfillment_status").$type<"unfulfilled" | "partial" | "fulfilled">().notNull().default("unfulfilled"),
    status: text("status").$type<"open" | "closed" | "cancelled">().notNull().default("open"),
    attentionReason: text("attention_reason"),
    holdReason: text("hold_reason"),
    holdResolution: text("hold_resolution").$type<"released" | "refunded">(),
    holdResolvedBy: text("hold_resolved_by"),
    holdResolutionNote: text("hold_resolution_note"),
    holdResolvedAt: ts("hold_resolved_at"),
    shippingAddress: jsonb("shipping_address").$type<MailingAddress | null>(),
    billingAddress: jsonb("billing_address").$type<MailingAddress | null>(),
    shippingMethod: jsonb("shipping_method"),
    note: text("note"),
    attributes: jsonb("attributes").$type<Attribute[]>().notNull().default(sql`'[]'`),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeChargeId: text("stripe_charge_id"),
    placedAt: ts("placed_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    /** The subscription contract this order is the origin or a renewal of, and the Stripe invoice it was made for (db/0012_subscriptions.sql). */
    subscriptionContractId: uuid("subscription_contract_id"),
    stripeInvoiceId: text("stripe_invoice_id"),
    // db/0010_orders_fulfillment.sql
    tags: text("tags").array().notNull().default(sql`'{}'`),
    cancelledAt: ts("cancelled_at"),
    cancelReason: text("cancel_reason"),
    cancelReservedBy: text("cancel_reserved_by"),
    cancelReservedAt: timestamp("cancel_reserved_at", { withTimezone: true }),
    cancelRestock: boolean("cancel_restock"),
    draftOrderId: uuid("draft_order_id"),
    editedAt: ts("edited_at"),
    /** db/0287: the level of the latest risk assessment (cm__order_risk_assessments); null before the order was assessed. */
    riskLevel: text("risk_level").$type<"LOW" | "MEDIUM" | "HIGH">(),
    /** Where an imported order came from and its id there (db/0015_import.sql). Both null for an order Archway took itself. */
    source: text("source").$type<"shopify">(),
    sourceId: text("source_id"),
    /** Agent channel that placed this order (db/0704_agent_checkout.sql). Null for storefront web orders. */
    agentSource: text("agent_source").$type<"ucp" | "acp">(),
    agentProfileUrl: text("agent_profile_url"),
    /** db/0283_markets.sql: the market the order was sold in, and the same order in the shop's currency (Shopify's shop_money). All `shop*` are null when the order was placed in the shop currency. */
    marketId: uuid("market_id"),
    shopCurrency: char("shop_currency", { length: 3 }),
    exchangeRate: numeric("exchange_rate", { precision: 20, scale: 10 }).notNull().default("1"),
    shopSubtotalMinor: bigint("shop_subtotal_minor", { mode: "bigint" }),
    shopDiscountMinor: bigint("shop_discount_minor", { mode: "bigint" }),
    shopShippingMinor: bigint("shop_shipping_minor", { mode: "bigint" }),
    shopTaxMinor: bigint("shop_tax_minor", { mode: "bigint" }),
    shopTotalMinor: bigint("shop_total_minor", { mode: "bigint" }),
    taxesIncluded: boolean("taxes_included").notNull().default(false),
    /** db/0724: the Stripe Tax calculation and transaction of an order that did not come from a checkout (a draft order). A checkout order keeps them on its checkout. */
    taxCalculationId: text("tax_calculation_id"),
    taxTransactionId: text("tax_transaction_id"),
    shopifyHistory: jsonb("shopify_history").$type<Record<string, unknown>>(),
    commitDurationMs: real("commit_duration_ms"),
    tipMinor: bigint("tip_minor", { mode: "bigint" }).notNull().default(0n),
    storeCreditMinor: bigint("store_credit_minor", { mode: "bigint" }).notNull().default(0n),
  },
  // Annotated: orders and subscription contracts point at each other, which TypeScript cannot infer.
  (t): PgTableExtraConfigValue[] => [
    check("cm__orders_tip_minor_ck", sql`tip_minor >= 0`),
    check("cm__orders_store_credit_minor_ck", sql`store_credit_minor >= 0`),
    check("cm_required_amount_total_minor_w2", sql`CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_amount_total_minor IS NOT NULL ELSE stripe_amount_total_minor IS NOT NULL END`),
    check("cm_required_checkout_session_id_w2", sql`CASE WHEN (payment_provider <> 'stripe' OR mit_claim_id IS NOT NULL) IS TRUE THEN (provider_session_id IS NOT NULL OR provider_payment_id IS NOT NULL OR mit_claim_id IS NOT NULL) ELSE stripe_checkout_session_id IS NOT NULL END`),
    check("cm_orders_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    ...landedCostRoute("cm_order", t),
    check("cm_order_landed_cost_mode", sql`landed_cost_mode IS NULL OR landed_cost_mode IN ('ddp', 'dap')`),
    check("cm_order_landed_cost_nonneg", sql`duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0`),
    check("cm_order_landed_cost_partition", sql`(landed_cost_mode = 'ddp') IS NOT TRUE OR tax_minor = 0`),
    check("cm_order_landed_cost_zero_unless_ddp", sql`(landed_cost_mode = 'ddp') IS TRUE OR (duty_minor = 0 AND import_tax_minor = 0 AND customs_fee_minor = 0)`),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }),
    foreignKey({ columns: [t.orgId, t.marketId], foreignColumns: [markets.orgId, markets.id] }),
    foreignKey({ columns: [t.orgId, t.customerId], foreignColumns: [customers.orgId, customers.id] }),
    foreignKey({ columns: [t.orgId, t.subscriptionContractId], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id] }),
    uniqueIndex("cm__orders_manual_terms_ix").on(t.orgId, sql`(manual_payment_terms->>'id')`).where(sql`(manual_payment_terms IS NOT NULL)`),
    uniqueIndex("cm__orders_invoice_ux").on(t.orgId, t.stripeInvoiceId).where(sql`(stripe_invoice_id IS NOT NULL)`),
    uniqueIndex("cm__orders_source_ux").on(t.orgId, t.source, t.sourceId).where(sql`(source_id IS NOT NULL)`),
    index("cm__orders_org_email_placed_ix").on(t.orgId, t.email, t.placedAt.desc()).where(sql`(email IS NOT NULL)`),
    index("cm__orders_org_customer_placed_ix").on(t.orgId, t.customerId, t.placedAt.desc()).where(sql`(customer_id IS NOT NULL)`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.checkoutId),
    unique().on(t.orgId, t.id, t.currency),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.number),
    unique().on(t.orgId, t.stripeCheckoutSessionId),
    unique().on(t.orgId, t.stripePaymentIntentId),
    uniqueIndex("cm__orders_provider_session_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerSessionId)
      .where(sql`provider_session_id IS NOT NULL`),
    uniqueIndex("cm__orders_provider_payment_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerPaymentId)
      .where(sql`provider_payment_id IS NOT NULL`),
    uniqueIndex("cm__orders_provider_invoice_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerInvoiceId)
      .where(sql`provider_invoice_id IS NOT NULL`),
    uniqueIndex("cm__orders_mit_claim_ux").on(t.orgId, t.mitClaimId)
      .where(sql`mit_claim_id IS NOT NULL`),
    index("cm__orders_provider_charge_ix").on(t.orgId, t.providerChargeId)
      .where(sql`provider_charge_id IS NOT NULL`),
    ...paymentRoute("cm_order", t),
    check("cm_order_provider_amount", sql`provider_amount_total_minor IS NULL OR provider_amount_total_minor >= 0`),
  ],
);

/** One part of a bundle line, as it was when the order was placed (db/0023_order_line_components.sql). `quantity` is per unit of the bundle. */
export type OrderLineComponent = {
  attributes?: Attribute[];
  requiresShipping?: boolean;
  variantId: string; productId: string | null; productTitle: string; variantTitle: string; sku: string | null; quantity: number; tracked: boolean;
};

export const orderComments = base.table(
  "cm__order_comments",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    author: text("author").notNull(),
    message: text("message").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
  ],
);

export const orderLines = base.table(
  "cm__order_lines",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    variantId: uuid("variant_id"),
    productId: uuid("product_id"),
    productTitle: text("product_title").notNull(),
    variantTitle: text("variant_title").notNull(),
    sku: text("sku"),
    shopifyLinePosition: integer("shopify_line_position"),
    /** db/0893: the shipment (cm__order_shipping_lines.group_key) this line ships in; null when the order is one shipment. */
    shipmentGroupKey: text("shipment_group_key"),
    sellingPlanId: bigint("selling_plan_id", { mode: "bigint" }),
    quantity: integer("quantity").notNull(),
    unitPriceMinor: bigint("unit_price_minor", { mode: "bigint" }).notNull(),
    discountMinor: bigint("discount_minor", { mode: "bigint" }).notNull().default(0n),
    taxReference: text("tax_reference"),
    taxRecoveryState: text("tax_recovery_state").$type<"known" | "pending" | "review">(),
    editedTaxMinor: bigint("edited_tax_minor", { mode: "bigint" }),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull().default(0n),
    requiresShipping: boolean("requires_shipping").notNull().default(true),
    /** db/0733: whether the line sold a gift card, as Shopify's LineItem.isGiftCard states it. Written by the importer; null where the source
     *  did not say (a line sold here, a file without the field): the line's product decides (src/reports/reports.ts giftCardLine). */
    isGiftCard: boolean("is_gift_card"),
    attributes: jsonb("attributes").$type<Attribute[]>().notNull().default(sql`'[]'`),
    /** db/0010: the quantity after an order edit (0 removes the line). Null until edited. `quantity` stays what was placed. */
    editedQuantity: integer("edited_quantity"),
    manualPaidQuantity: integer("manual_paid_quantity"),
    /** db/0287: what an order edit took off this line, for the quantity it has now. */
    editDiscountMinor: bigint("edit_discount_minor", { mode: "bigint" }).notNull().default(0n),
    /** The order edit that added this line; null for a line of the order as placed. */
    addedByEditId: uuid("added_by_edit_id"),
    /** db/0700: the exchange return that added this line on approval; null for placed or edit lines. */
    addedByReturnId: uuid("added_by_return_id"),
    /** db/0023: for a bundle line, its parts when the order was placed; empty for any other line. */
    components: jsonb("components").$type<OrderLineComponent[]>().notNull().default(sql`'[]'`),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.addedByReturnId], foreignColumns: [returns.orgId, returns.orderId, returns.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.orderId, t.id),
  ],
);

export const orderDiscounts = base.table(
  "cm__order_discounts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    discountCodeId: uuid("discount_code_id"),
    code: text("code").notNull(),
    kind: text("kind").$type<"percentage" | "fixed_amount" | "buy_x_get_y" | "free_shipping">().notNull(),
    percentOff: numeric("percent_off", { precision: 5, scale: 2 }),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.discountCodeId], foreignColumns: [discountCodes.orgId, discountCodes.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

export const paymentTransactions = base.table(
  "cm__payment_transactions",
  {
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerObjectId: text("provider_object_id"),
    providerSessionId: text("provider_session_id"),
    providerChargeId: text("provider_charge_id"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    kind: text("kind").$type<"authorization" | "capture" | "sale" | "void" | "refund" | "dispute" | "manual">().notNull(),
    status: text("status").$type<"pending" | "succeeded" | "failed">().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    /** The currency Stripe reported for this payment, kept beside the order's own. Null on rows written before it was recorded. */
    providerCurrency: char("provider_currency", { length: 3 }),
    provider: text("provider").$type<PaymentProviderId | "gift_card" | "manual" | "store_credit">().notNull().default("stripe"),
    giftCardId: uuid("gift_card_id"),
    stripeObjectId: text("stripe_object_id"),
    providerPaymentId: text("provider_payment_id"),
    stripeSessionId: text("stripe_session_id"),
    providerEventId: text("provider_event_id").notNull(),
    editAllocations: jsonb("edit_allocations").$type<Record<string, string>>(),
    /** db/0732: the payment's place among the order's money writes, from base.cm__money_write_seq (the column default), as an edit's and a refund's. */
    writeSeq: bigint("write_seq", { mode: "bigint" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_required_object_id_w2", sql`CASE WHEN (provider NOT IN ('stripe', 'gift_card', 'manual', 'store_credit')) IS TRUE THEN provider_object_id IS NOT NULL ELSE stripe_object_id IS NOT NULL END`),
    check("cm_payment_txn_provider_domain_w2", sql`(provider NOT IN ('gift_card', 'manual', 'store_credit') AND gift_card_id IS NULL AND kind <> 'manual') OR (provider = 'gift_card' AND gift_card_id IS NOT NULL AND kind <> 'manual') OR (provider = 'store_credit' AND gift_card_id IS NULL AND kind IN ('sale', 'refund')) OR (provider = 'manual' AND gift_card_id IS NULL AND kind = 'manual' AND status = 'succeeded')`),
    check("cm_payment_transactions_complete_w2", sql`(provider NOT IN ('stripe', 'gift_card', 'manual', 'store_credit')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    foreignKey({ columns: [t.orgId, t.orderId, t.currency], foreignColumns: [orders.orgId, orders.id, orders.currency] }),
    foreignKey({ columns: [t.orgId, t.giftCardId], foreignColumns: [giftCards.orgId, giftCards.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.providerEventId, t.stripeObjectId),
    uniqueIndex("cm__payment_txns_provider_authorization_ux").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerPaymentId, t.kind)
      .where(sql`kind = 'authorization' AND status = 'succeeded' AND provider_payment_id IS NOT NULL AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL`),
    uniqueIndex("cm__payment_txns_manual_capture_order_ux").on(t.orgId, t.orderId)
      .where(sql`kind = 'capture' AND status = 'succeeded' AND provider <> 'gift_card' AND provider_event_id LIKE 'manual_capture:%' AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL`),
    uniqueIndex("cm__stripe_sale_payment_once").on(t.orgId, t.provider, t.providerPaymentId, t.kind)
      .where(sql`provider = 'stripe' AND kind = 'sale' AND status = 'succeeded'`),
    uniqueIndex("cm__stripe_sale_session_once").on(t.orgId, t.provider, t.stripeSessionId, t.kind)
      .where(sql`provider = 'stripe' AND kind = 'sale' AND status = 'succeeded' AND stripe_session_id IS NOT NULL`),
    uniqueIndex("cm__manual_payment_once").on(t.orgId, t.orderId).where(sql`kind = 'manual'`),
    uniqueIndex("cm__provider_sale_payment_once").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerPaymentId, t.kind)
      .where(sql`provider IN ('stripe', 'braintree', 'adyen') AND kind = 'sale' AND status = 'succeeded' AND provider_payment_id IS NOT NULL`),
    uniqueIndex("cm__provider_sale_session_once").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerSessionId, t.kind)
      .where(sql`provider IN ('stripe', 'braintree', 'adyen') AND kind = 'sale' AND status = 'succeeded' AND provider_session_id IS NOT NULL`),
    uniqueIndex("cm__provider_sale_payment_once_w2").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerPaymentId, t.kind)
      .where(sql`provider NOT IN ('stripe', 'braintree', 'adyen', 'gift_card', 'manual') AND kind = 'sale' AND status = 'succeeded' AND provider_payment_id IS NOT NULL`),
    uniqueIndex("cm__provider_sale_session_once_w2").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerSessionId, t.kind)
      .where(sql`provider NOT IN ('stripe', 'braintree', 'adyen', 'gift_card', 'manual') AND kind = 'sale' AND status = 'succeeded' AND provider_session_id IS NOT NULL`),
    uniqueIndex("cm__payment_transactions_event_provider_object_ux").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerEventId, t.providerObjectId)
      .where(sql`provider_object_id IS NOT NULL`),
    index("cm__payment_transactions_provider_object_ix").on(t.orgId, t.provider, t.providerObjectId, t.createdAt)
      .where(sql`provider_object_id IS NOT NULL`),
    ...paymentRoute("cm_payment_transaction", t),
  ],
);

export type ReturnTaxCredit = EditTaxCredit & { id: string; needsReconciliation?: boolean };

export type RefundTaxLeg = {
  paymentIntent?: string | null;
  sourceEditId: string | null;
  transaction: string | null;
  amountMinor: string;
  creditId?: string;
  needsReconciliation?: boolean;
  providerBreakdownVerified?: boolean;
  providerTaxMinor?: string;
  /** `ownTaxMinor`: the order's own tax of the units this leg gives back on the line, which `taxMinor` (what Stripe is told to take) may differ from. */
  lines?: { reference: string; amountMinor: number; taxMinor: number; ownTaxMinor?: number }[];
  reversalId?: string;
  correctionId?: string;
};

export const refunds = base.table(
  "cm__refunds",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerRefundId: text("provider_refund_id"),
    providerPaymentId: text("provider_payment_id"),
    taxProvider: text("tax_provider").$type<"none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates">(),
    taxAccountId: uuid("tax_account_id"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    shippingMinor: bigint("shipping_minor", { mode: "bigint" }).notNull().default(0n),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull().default(0n),
    dutyMinor: bigint("duty_minor", { mode: "bigint" }).notNull().default(0n),
    importTaxMinor: bigint("import_tax_minor", { mode: "bigint" }).notNull().default(0n),
    customsFeeMinor: bigint("customs_fee_minor", { mode: "bigint" }).notNull().default(0n),
    reason: text("reason"),
    giftTransactionId: uuid("gift_transaction_id"),
    stripeRefundId: text("stripe_refund_id"),
    baseRefundRequestId: uuid("base_refund_request_id"),
    /** The payment intent this refund was made against when it is not the order's own: one an order edit's payment link was paid with (db/0289). Null: the order's own. */
    paymentIntent: text("payment_intent"),
    /** The Stripe Tax reversal that took this refund off the order's recorded tax transaction (db/0021_refund_tax_reversal.sql). */
    taxReversalId: text("tax_reversal_id"),
    taxCorrectionId: text("tax_correction_id"),
    returnId: uuid("return_id"),
    returnTaxCredits: jsonb("return_tax_credits").$type<ReturnTaxCredit[]>(),
    taxReversalLegs: jsonb("tax_reversal_legs").$type<RefundTaxLeg[]>(),
    status: text("status").$type<"pending" | "succeeded" | "failed">().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** db/0517: the order this row was written in, from one sequence shared with cm__order_edits, taken by the database when the row is inserted under the order's lock. Null on a row from before the file. Code never writes it. */
    writeSeq: bigint("write_seq", { mode: "bigint" }),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    check("cm_refunds_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    check("cm_refund_landed_cost_nonneg", sql`duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0`),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.giftTransactionId], foreignColumns: [paymentTransactions.orgId, paymentTransactions.id] }),
    foreignKey({ name: "cm__refunds_base_request_fk", columns: [t.orgId, t.baseRefundRequestId], foreignColumns: [govRequests.orgId, govRequests.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.orderId, t.id),
    unique().on(t.orgId, t.stripeRefundId),
    uniqueIndex("cm__refunds_provider_refund_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerRefundId)
      .where(sql`provider_refund_id IS NOT NULL`),
    ...paymentRoute("cm_refund", t),
  ],
);

export type RefundRestockType = "RETURN" | "CANCEL" | "NO_RESTOCK";
export type RefundRestockEntry = {
  orderLineId: string;
  quantity: number;
  restockType: "RETURN" | "CANCEL";
  locationId: string | null;
};

/** One Stripe dispute of an order's payment (db/0031_disputes.sql). */
export const disputes = base.table(
  "cm__disputes",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerDisputeId: text("provider_dispute_id"),
    providerChargeId: text("provider_charge_id"),
    providerPaymentId: text("provider_payment_id"),
    providerRawStatus: text("provider_raw_status"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    stripeDisputeId: text("stripe_dispute_id"),
    stripeChargeId: text("stripe_charge_id"),
    /** db/0721: the payment intent of the disputed payment (the order's own, or an order edit's). Null for a dispute seen before it, unless it is on the order's own charge. */
    paymentIntent: text("payment_intent"),
    /** db/0716: the number in its ShopifyPaymentsDispute gid. */
    legacyId: bigint("legacy_id", { mode: "bigint" }).generatedAlwaysAsIdentity(),
    kind: text("kind").$type<"chargeback" | "inquiry">().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull(),
    outcome: text("outcome").$type<"won" | "lost" | "closed">(),
    evidenceDueBy: ts("evidence_due_by"),
    evidenceSentOn: ts("evidence_sent_on"),
    evidenceSubmissionCount: integer("evidence_submission_count").notNull().default(0),
    openedAt: ts("opened_at").notNull(),
    closedAt: ts("closed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_required_dispute_id_w2", sql`CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_dispute_id IS NOT NULL ELSE stripe_dispute_id IS NOT NULL END`),
    check("cm_disputes_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.stripeDisputeId),
    unique().on(t.orgId, t.legacyId),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    uniqueIndex("cm__disputes_provider_dispute_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerDisputeId)
      .where(sql`provider_dispute_id IS NOT NULL`),
    index("cm__disputes_provider_lookup_ix").on(t.orgId, t.paymentProvider, t.providerDisputeId).where(sql`provider_dispute_id IS NOT NULL`),
    ...paymentRoute("cm_dispute", t),
  ],
);

/** One governed refund's committed plan and stored answer (db/0020_refund_plans.sql, db/0710_refund_lines.sql). */
export const refundPlans = base.table(
  "cm__refund_plans",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerMinor: bigint("provider_minor", { mode: "bigint" }),
    orgId: uuid("org_id").notNull(),
    requestId: uuid("request_id").notNull(),
    orderId: uuid("order_id").notNull(),
    committedMinor: bigint("committed_minor", { mode: "bigint" }).notNull(),
    stripeMinor: bigint("stripe_minor", { mode: "bigint" }),
    result: jsonb("result").$type<Record<string, unknown>>().notNull(),
    replacementGiftCardId: uuid("replacement_gift_card_id"),
    codeShown: boolean("code_shown").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    restocked: boolean("restocked").notNull().default(false),
    restockPlan: jsonb("restock_plan").$type<RefundRestockEntry[]>().notNull().default(sql`'[]'::jsonb`),
  },
  (t) => [
    check("cm_required_minor_w2", sql`CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_minor IS NOT NULL ELSE stripe_minor IS NOT NULL END`),
    check("cm_refund_plans_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    primaryKey({ columns: [t.orgId, t.requestId] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    ...paymentRoute("cm_refund_plan", t),
    check("cm_refund_plan_provider_amount", sql`provider_minor IS NULL OR provider_minor >= 0`),
  ],
);

export const refundLines = base.table(
  "cm__refund_lines",
  {
    orgId: uuid("org_id").notNull(),
    refundId: uuid("refund_id").notNull(),
    orderId: uuid("order_id").notNull(),
    orderLineId: uuid("order_line_id").notNull(),
    quantity: integer("quantity").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    restock: boolean("restock").notNull().default(false),
    restockType: text("restock_type").$type<RefundRestockType>().notNull().default("NO_RESTOCK"),
    locationId: uuid("location_id"),
    subtotalMinor: bigint("subtotal_minor", { mode: "bigint" }).notNull().default(0n),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull().default(0n),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.orderLineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.refundId], foreignColumns: [refunds.orgId, refunds.orderId, refunds.id] }),
    primaryKey({ columns: [t.orgId, t.refundId, t.orderLineId] }),
    index("cm__refund_lines_order_line_ix").on(t.orgId, t.orderLineId),
  ],
);

export const fulfillments = base.table(
  "cm__fulfillments",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    locationId: uuid("location_id").notNull(),
    status: text("status").$type<"pending" | "open" | "success" | "cancelled" | "failure">().notNull(),
    trackingCompany: text("tracking_company"),
    trackingNumber: text("tracking_number"),
    trackingUrl: text("tracking_url"),
    createdAt: ts("created_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    // db/0010_orders_fulfillment.sql
    legacyId: bigint("legacy_id", { mode: "bigint" }),
    fulfillmentOrderId: uuid("fulfillment_order_id"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    notifyCustomer: boolean("notify_customer").notNull().default(false),
    shipmentStatus: text("shipment_status").$type<ShipmentStatus>(),
    provider: text("provider").notNull().default("manual"),
    providerRef: text("provider_ref"),
    cancelledAt: ts("cancelled_at"),
    /** db/0514: the variants whose stock this fulfilment took, as tracked when it shipped; null when it was made by code that did not record them. */
    stockVariantIds: uuid("stock_variant_ids").array(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.fulfillmentOrderId], foreignColumns: [fulfillmentOrders.orgId, fulfillmentOrders.orderId, fulfillmentOrders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.orderId, t.id),
    // Partial unique index in the SQL (where legacy_id is not null); only its columns and predicate are given here.
    uniqueIndex("cm__fulfillments_legacy_ux").on(t.orgId, t.legacyId).where(sql`legacy_id IS NOT NULL`),
  ],
);

export type ShipmentStatus = "label_printed" | "label_purchased" | "attempted_delivery" | "ready_for_pickup" | "confirmed" | "in_transit" | "out_for_delivery" | "delivered" | "failure" | "carrier_picked_up" | "delayed";
/** Shopify's FulfillmentOrderRequestStatus, lower case (db/0830). */
export type FulfillmentOrderRequestStatus = "unsubmitted" | "submitted" | "accepted" | "rejected" | "cancellation_requested" | "cancellation_accepted" | "cancellation_rejected" | "closed";
/** Shopify's FulfillmentOrderStatus, lower case (db/0605). */
export type FulfillmentOrderStatus = "open" | "in_progress" | "closed" | "cancelled" | "on_hold" | "scheduled" | "incomplete";
export type HoldReason = "awaiting_payment" | "awaiting_return_items" | "high_risk_of_fraud" | "incorrect_address" | "inventory_out_of_stock" | "online_store_post_purchase_cross_sell" | "other" | "unknown_delivery_date";

export const fulfillmentOrders = base.table(
  "cm__fulfillment_orders",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    orderId: uuid("order_id").notNull(),
    locationId: uuid("location_id").notNull(),
    /** db/0700: non-null when this fulfilment order was created for an approved exchange return. */
    returnId: uuid("return_id"),
    status: text("status").$type<FulfillmentOrderStatus>().notNull().default("open"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    // db/0605_fulfillment_depth.sql
    fulfillAt: ts("fulfill_at"),
    deliveryMethod: text("delivery_method").$type<"SHIPPING" | "LOCAL" | "PICK_UP" | "NONE">().notNull().default("SHIPPING"),
    // db/0830_fulfillment_services.sql: the fulfilment request to a fulfilment service (src/fulfillment/services.ts).
    requestStatus: text("request_status").$type<FulfillmentOrderRequestStatus>().notNull().default("unsubmitted"),
    requestMessage: text("request_message"),
    /** db/0893: the shipment this fulfilment order ships (null for an order that is one shipment with no shipping line row). */
    shippingLineId: uuid("shipping_line_id"),
    shipmentGroupKey: text("shipment_group_key"),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ name: "cm__fulfillment_orders_shipping_line_fk", columns: [t.orgId, t.shippingLineId], foreignColumns: [orderShippingLines.orgId, orderShippingLines.id] }),
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.returnId], foreignColumns: [returns.orgId, returns.orderId, returns.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.orderId, t.id),
    uniqueIndex("cm__fulfillment_orders_order_loc_ux").on(t.orgId, t.orderId, t.locationId, sql`(coalesce(shipment_group_key, ''))`).where(sql`return_id IS NULL`),
    uniqueIndex("cm__fulfillment_orders_return_loc_ux").on(t.orgId, t.orderId, t.locationId, t.returnId).where(sql`return_id IS NOT NULL`),
  ],
);

/** What each fulfilment order has to ship: the quantity of an order line assigned to it (db/0605). */
export const fulfillmentOrderLines = base.table(
  "cm__fulfillment_order_lines",
  {
    orgId: uuid("org_id").notNull(),
    fulfillmentOrderId: uuid("fulfillment_order_id").notNull(),
    orderId: uuid("order_id").notNull(),
    orderLineId: uuid("order_line_id").notNull(),
    quantity: integer("quantity").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.orderId, t.fulfillmentOrderId], foreignColumns: [fulfillmentOrders.orgId, fulfillmentOrders.orderId, fulfillmentOrders.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.orderLineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
    primaryKey({ columns: [t.orgId, t.fulfillmentOrderId, t.orderLineId] }),
  ],
);

/** Shopify's FulfillmentHold: a fulfilment order waits while one is unreleased. Not the payment-mismatch hold of an order (db/0605). */
export const fulfillmentHolds = base.table(
  "cm__fulfillment_holds",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    orderId: uuid("order_id").notNull(),
    fulfillmentOrderId: uuid("fulfillment_order_id").notNull(),
    handle: text("handle").notNull().default(""),
    reason: text("reason").$type<HoldReason>().notNull(),
    reasonNotes: text("reason_notes"),
    externalId: text("external_id"),
    heldBy: text("held_by").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    releasedAt: ts("released_at"),
    releasedBy: text("released_by"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.orderId, t.fulfillmentOrderId], foreignColumns: [fulfillmentOrders.orgId, fulfillmentOrders.orderId, fulfillmentOrders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    uniqueIndex("cm__fulfillment_holds_live_handle_ux").on(t.orgId, t.fulfillmentOrderId, t.handle).where(sql`released_at IS NULL`),
  ],
);

/** A move of fulfilment order lines to another location: the audit row and the reference of its stock ledger entries (db/0605). */
export const fulfillmentOrderMoves = base.table(
  "cm__fulfillment_order_moves",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    fromFulfillmentOrderId: uuid("from_fulfillment_order_id").notNull(),
    toFulfillmentOrderId: uuid("to_fulfillment_order_id").notNull(),
    fromLocationId: uuid("from_location_id").notNull(),
    toLocationId: uuid("to_location_id").notNull(),
    lines: jsonb("lines").$type<{ orderLineId: string; quantity: number }[]>().notNull(),
    forced: boolean("forced").notNull().default(false),
    movedBy: text("moved_by").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.orderId, t.fromFulfillmentOrderId], foreignColumns: [fulfillmentOrders.orgId, fulfillmentOrders.orderId, fulfillmentOrders.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.toFulfillmentOrderId], foreignColumns: [fulfillmentOrders.orgId, fulfillmentOrders.orderId, fulfillmentOrders.id] }),
    foreignKey({ columns: [t.orgId, t.fromLocationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ columns: [t.orgId, t.toLocationId], foreignColumns: [locations.orgId, locations.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

/** Shopify's FulfillmentEvent: one step of a shipment (db/0605). */
export const fulfillmentEvents = base.table(
  "cm__fulfillment_events",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    orderId: uuid("order_id").notNull(),
    fulfillmentId: uuid("fulfillment_id").notNull(),
    status: text("status").$type<ShipmentStatus>().notNull(),
    message: text("message"),
    happenedAt: ts("happened_at").notNull(),
    estimatedDeliveryAt: ts("estimated_delivery_at"),
    address1: text("address1"),
    city: text("city"),
    province: text("province"),
    country: text("country"),
    zip: text("zip"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    source: text("source").notNull().default("manual"),
    externalId: text("external_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.orderId, t.fulfillmentId], foreignColumns: [fulfillments.orgId, fulfillments.orderId, fulfillments.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    uniqueIndex("cm__fulfillment_events_external_ux").on(t.orgId, t.fulfillmentId, t.source, t.externalId).where(sql`external_id IS NOT NULL`),
  ],
);

/** Local delivery of a location: switched on, with instructions and the coordinates radius zones measure from (db/0605). */
export const localDeliverySettings = base.table(
  "cm__local_delivery_settings",
  {
    orgId: uuid("org_id").notNull(),
    locationId: uuid("location_id").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    instructions: text("instructions").notNull().default(""),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    primaryKey({ columns: [t.orgId, t.locationId] }),
  ],
);

/** A delivery zone of a location: postcodes or a radius, with a price and a minimum order (db/0605). */
export const localDeliveryZones = base.table(
  "cm__local_delivery_zones",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    locationId: uuid("location_id").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<"postcodes" | "radius">().notNull(),
    country: text("country").notNull(),
    postcodes: text("postcodes").array().notNull().default(sql`'{}'`),
    radiusKm: numeric("radius_km", { precision: 8, scale: 2 }),
    priceMinor: bigint("price_minor", { mode: "bigint" }).notNull(),
    minOrderMinor: bigint("min_order_minor", { mode: "bigint" }),
    position: integer("position").notNull().default(0),
    active: boolean("active").notNull().default(true),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

/** The shop's packing slip Liquid template (db/0605). No row: the built-in one. */
export const packingSlipTemplates = base.table(
  "cm__packing_slip_templates",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    body: text("body").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId] }),
  ],
);

export type DraftLine = {
  variantId: string | null; productId: string | null; title: string; variantTitle: string; sku: string | null;
  quantity: number; unitPriceMinor: string; discountMinor: string; taxMinor?: string; taxable?: boolean; requiresShipping: boolean;
  attributes?: Attribute[];
};

export const draftOrders = base.table(
  "cm__draft_orders",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerSessionId: text("provider_session_id"),
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    number: integer("number").notNull(),
    status: text("status").$type<"open" | "completed">().notNull().default("open"),
    email: text("email"),
    // Set by a trigger (db/0622) when email is written or changed: when, and who held the address then. Never written by the app.
    emailHolderId: uuid("email_holder_id"),
    emailWrittenAt: timestamp("email_written_at", { withTimezone: true }),
    customerId: uuid("customer_id"),
    currency: char("currency", { length: 3 }).notNull(),
    lines: jsonb("lines").$type<DraftLine[]>().notNull().default(sql`'[]'`),
    subtotalMinor: bigint("subtotal_minor", { mode: "bigint" }).notNull().default(0n),
    discountMinor: bigint("discount_minor", { mode: "bigint" }).notNull().default(0n),
    shippingMinor: bigint("shipping_minor", { mode: "bigint" }).notNull().default(0n),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull().default(0n),
    totalMinor: bigint("total_minor", { mode: "bigint" }).notNull().default(0n),
    shippingAddress: jsonb("shipping_address").$type<MailingAddress | null>(),
    billingAddress: jsonb("billing_address").$type<MailingAddress | null>(),
    shippingTitle: text("shipping_title"),
    note: text("note"),
    tags: text("tags").array().notNull().default(sql`'{}'`),
    completedOrderId: uuid("completed_order_id"),
    completedAt: ts("completed_at"),
    paymentUrl: text("payment_url"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    /** db/0724: DraftOrderInput.taxExempt, and the Stripe Tax calculation the draft's tax came from (null when the shop does not calculate tax). */
    taxExempt: boolean("tax_exempt").notNull().default(false),
    taxCalculationId: text("tax_calculation_id"),
    taxesIncluded: boolean("taxes_included").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    check("cm_draft_orders_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    foreignKey({ columns: [t.orgId, t.customerId], foreignColumns: [customers.orgId, customers.id] }),
    foreignKey({ columns: [t.orgId, t.completedOrderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.number),
    uniqueIndex("cm__draft_orders_provider_session_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerSessionId)
      .where(sql`provider_session_id IS NOT NULL`),
    ...paymentRoute("cm_draft_order", t),
  ],
);

export type EditTaxCredit = { needsReconciliation?: boolean; reference: string | null; amountMinor: string; taxMinor: string; sourceEditId: string | null };

export type OrderEditChange = {
  op: "add" | "set_quantity" | "remove"; lineId: string; variantId: string | null; title: string; fromQuantity: number; toQuantity: number; unitPriceMinor: string;
  taxCredit?: EditTaxCredit;
  taxReference?: string;
  /** What the change did to the line's money, tax included (signed: an addition is positive). Missing on edits made before it was recorded. */
  grossMinor?: string;
  /** The tax part of grossMinor (signed). Missing on edits made before it was recorded. */
  taxChangeMinor?: string;
  /** The refunds by line this cut took units off, written when it commits (orders/paid-units.ts); absent on a change that took none. A refund that failed no longer counts. */
  absorbed?: { refundId: string; units: number; unitMinor: string }[];
};

export type OrderEditShippingChange = {
  op: "add_shipping" | "update_shipping" | "remove_shipping";
  shippingLineId: string;
  title: string;
  fromPriceMinor: string | null;
  toPriceMinor: string | null;
};

export const orderEdits = base.table(
  "cm__order_edits",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    actor: text("actor").notNull(),
    note: text("note"),
    changes: jsonb("changes").$type<OrderEditChange[]>().notNull(),
    priceDifferenceMinor: bigint("price_difference_minor", { mode: "bigint" }).notNull(),
    shippingDifferenceMinor: bigint("shipping_difference_minor", { mode: "bigint" }).notNull().default(0n),
    shippingChanges: jsonb("shipping_changes").$type<OrderEditShippingChange[]>().notNull().default(sql`'[]'`),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** db/0517: the order this row was written in, as on cm__refunds.write_seq. */
    writeSeq: bigint("write_seq", { mode: "bigint" }),
    /** db/0287: the staged session this edit was committed from, whether the customer was told, and what it left to settle (signed: positive is owed). */
    sessionId: uuid("session_id"),
    notifyCustomer: boolean("notify_customer").notNull().default(false),
    balanceMinor: bigint("balance_minor", { mode: "bigint" }),
    paymentSessionId: text("payment_session_id"),
    paymentUrl: text("payment_url"),
    paidMinor: bigint("paid_minor", { mode: "bigint" }).notNull().default(0n),
    allocatedPaidMinor: bigint("allocated_paid_minor", { mode: "bigint" }),
    allocatedTaxMinor: bigint("allocated_tax_minor", { mode: "bigint" }),
    taxReconciliationError: text("tax_reconciliation_error"),
    paidAt: ts("paid_at"),
    paidBy: text("paid_by"),
    /** db/0724: what the edit did to the order's tax (already inside priceDifferenceMinor), the calculation it came from, and the Stripe Tax transaction that recorded an increase once paid. */
    taxDifferenceMinor: bigint("tax_difference_minor", { mode: "bigint" }).notNull().default(0n),
    taxCalculationId: text("tax_calculation_id"),
    taxCollectionCalculationId: text("tax_collection_calculation_id"),
    taxTransactionId: text("tax_transaction_id"),
    exchangeSaleMinor: bigint("exchange_sale_minor", { mode: "bigint" }),
    exchangeFundedMinor: bigint("exchange_funded_minor", { mode: "bigint" }).notNull().default(0n),
    /** The money (tax included) that transaction recorded, which a later refund can reverse. */
    taxRecordedMinor: bigint("tax_recorded_minor", { mode: "bigint" }).notNull().default(0n),
  },
  (t) => [
    index("cm__order_edits_funded_tax_due").on(t.orgId, t.orderId).where(sql`
      ${t.exchangeSaleMinor} > 0 and ${t.exchangeSaleMinor} <= ${t.exchangeFundedMinor} + coalesce(${t.allocatedPaidMinor}, 0)
      and ${t.taxTransactionId} is null and ${t.taxReconciliationError} is null`),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

/** Removed merchandise applied as payment for a different edit line. The remaining credit can be refunded in cash. */
export const editTaxTransfers = base.table("cm__edit_tax_transfers", {
  orgId: uuid("org_id").notNull(),
  orderId: uuid("order_id").notNull(),
  editId: uuid("edit_id").notNull(),
  creditId: text("credit_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  sourceEditId: uuid("source_edit_id"),
  reference: text("reference"),
  grossMinor: bigint("gross_minor", { mode: "bigint" }).notNull(),
  taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull(),
  reversalId: text("reversal_id"),
  error: text("error"),
}, t => [
  primaryKey({ columns: [t.orgId, t.editId, t.creditId] }),
  foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
  foreignKey({ columns: [t.orgId, t.editId], foreignColumns: [orderEdits.orgId, orderEdits.id] }),
  foreignKey({ columns: [t.orgId, t.sourceEditId], foreignColumns: [orderEdits.orgId, orderEdits.id] }),
  index("cm__edit_tax_transfers_order").on(t.orgId, t.orderId),
  index("cm__edit_tax_transfers_pending").on(t.orgId).where(sql`reversal_id IS NULL AND error IS NULL`),
]);

/** The portion of a payment collected on a taxable edit. Stripe records each portion independently. */
export const orderEditTaxPayments = base.table("cm__order_edit_tax_payments", {
  orgId: uuid("org_id").notNull(),
  editId: uuid("edit_id").notNull(),
  paymentId: uuid("payment_id").notNull(),
  amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
  taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull(),
  reference: text("reference").notNull(),
  calculationId: text("calculation_id"),
  taxTransactionId: text("tax_transaction_id"),
  reconciliationError: text("reconciliation_error"),
}, (t) => [
  primaryKey({ columns: [t.orgId, t.editId, t.paymentId] }),
  foreignKey({ columns: [t.orgId, t.editId], foreignColumns: [orderEdits.orgId, orderEdits.id] }),
  foreignKey({ columns: [t.orgId, t.paymentId], foreignColumns: [paymentTransactions.orgId, paymentTransactions.id] }),
]);

/** A staged line of an order edit session (Shopify's CalculatedLineItem). Money is a string of minor units. */
export type StagedLine = {
  id: string; orderLineId: string | null; kind: "existing" | "variant" | "custom"; variantId: string | null; productId: string | null;
  title: string; variantTitle: string; sku: string | null; unitPriceMinor: string; quantity: number; taxable?: boolean; requiresShipping: boolean; restock: boolean;
};
/** A discount staged on one line (orderEditAddLineItemDiscount): a percentage in basis points, or a fixed amount for the whole line. */
export type StagedDiscount = { id: string; carried?: boolean; lineId: string; description: string; kind: "percent" | "fixed"; basisPoints?: number; amountMinor?: string };

export type StagedShippingLine = {
  id: string;
  title: string;
  priceMinor: string;
  originalPriceMinor: string | null;
  stagedStatus: "existing" | "added" | "updated" | "removed";
};

export type SessionTaxQuote = { forVersion: number; forOrderVersion: number; taxMinor: string; calculationId: string | null; collectionCalculationId?: string | null; lineTaxes?: Record<string, string>; credits?: Record<string, EditTaxCredit>; shippingTaxMinor?: string; error?: string };

export const orderEditSessions = base.table(
  "cm__order_edit_sessions",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    status: text("status").$type<"open" | "committed" | "discarded">().notNull().default("open"),
    actor: text("actor").notNull(),
    baseVersion: integer("base_version").notNull(),
    lines: jsonb("lines").$type<StagedLine[]>().notNull().default(sql`'[]'`),
    discounts: jsonb("discounts").$type<StagedDiscount[]>().notNull().default(sql`'[]'`),
    shippingLines: jsonb("shipping_lines").$type<StagedShippingLine[]>().notNull().default(sql`'[]'`),
    committedEditId: uuid("committed_edit_id"),
    /** db/0724: the tax quote of the staged lines, current only for the session and order versions it names. */
    taxQuote: jsonb("tax_quote").$type<SessionTaxQuote>(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__order_edit_sessions_open_ux").on(t.orgId, t.orderId).where(sql`(status = 'open')`),
  ],
);

/** A fact of an order risk assessment, as Shopify's OrderRiskAssessmentFact: a sentence and whether it speaks for or against the order. */
export type RiskFact = { description: string; sentiment: "NEGATIVE" | "NEUTRAL" | "POSITIVE"; signal: string };

export const orderRiskAssessments = base.table(
  "cm__order_risk_assessments",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    riskLevel: text("risk_level").$type<"LOW" | "MEDIUM" | "HIGH">().notNull(),
    provider: text("provider").notNull().default("archway"),
    facts: jsonb("facts").$type<RiskFact[]>().notNull().default(sql`'[]'`),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

export const fulfillmentLines = base.table(
  "cm__fulfillment_lines",
  {
    orgId: uuid("org_id").notNull(),
    fulfillmentId: uuid("fulfillment_id").notNull(),
    orderId: uuid("order_id").notNull(),
    orderLineId: uuid("order_line_id").notNull(),
    quantity: integer("quantity").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.orderId, t.fulfillmentId], foreignColumns: [fulfillments.orgId, fulfillments.orderId, fulfillments.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.orderLineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
    primaryKey({ columns: [t.orgId, t.fulfillmentId, t.orderLineId] }),
  ],
);

export const providerEvents = base.table(
  "cm__provider_events",
  {
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerPaymentId: text("provider_payment_id"),
    providerChargeId: text("provider_charge_id"),
    providerRefundId: text("provider_refund_id"),
    providerDisputeId: text("provider_dispute_id"),
    envelopeVersion: integer("envelope_version"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at"),
    leaseUntil: ts("lease_until"),
    terminalDisposition: text("terminal_disposition"),
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    processedAt: ts("processed_at"),
    lastError: text("last_error"),
    /** db/0761: the customers whose erasure kept this body while it waited to be processed; a repeat erasure clears it once processed. */
    erasedFor: uuid("erased_for").array(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.provider, t.eventId] }),
    index("cm__provider_events_payment_ix").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerPaymentId)
      .where(sql`provider_payment_id IS NOT NULL`),
    index("cm__provider_events_charge_ix").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerChargeId)
      .where(sql`provider_charge_id IS NOT NULL`),
    index("cm__provider_events_refund_ix").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerRefundId)
      .where(sql`provider_refund_id IS NOT NULL`),
    index("cm__provider_events_dispute_ix").on(t.orgId, t.provider, t.providerAccountId, t.merchantAccountId, t.providerDisputeId)
      .where(sql`provider_dispute_id IS NOT NULL`),
    index("cm__provider_events_replay_due_ix").on(t.orgId, t.nextAttemptAt, t.receivedAt)
      .where(sql`processed_at IS NULL AND terminal_disposition IS NULL`),
    ...paymentRoute("cm_provider_event", t),
    index("cm__provider_events_org_unprocessed_ix").on(t.orgId, t.provider, t.receivedAt).where(sql`(processed_at IS NULL)`),
  ],
);

export const outbox = base.table(
  "cm__outbox",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    topic: text("topic").notNull(),
    payload: jsonb("payload").notNull(),
    emailRecipient: text("email_recipient"),
    emailEnvelope: text("email_envelope"),
    createdAt: ts("created_at").notNull().defaultNow(),
    deliveredAt: ts("delivered_at"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    lastError: text("last_error"),
    /** db/0481: when set, only the webhook subscriptions of this app installation receive the row (app/uninstalled). */
    audienceInstallationId: uuid("audience_installation_id"),
    /** db/0623: the customers this event is about, set by a trigger when the row is written. Erasure reads it. */
    subjectCustomerIds: uuid("subject_customer_ids").array(),
    /** db/0623: the structured email values of the payload, lower case, set by the same trigger. Erasure reads it. */
    subjectEmails: text("subject_emails").array(),
    /** db/0623: the one customer the event is about by its own references (else null). An erasure wipes a row it owns; from any other row it takes only its own values. */
    subjectOwnerId: uuid("subject_owner_id"),
    /** db/0875: commit-time immutable snapshot for native `archway_v1` webhook deliveries. */
    snapshot: jsonb("snapshot").$type<Record<string, unknown> | null>(),
    /** db/0879: set once local server-side purchase recording has examined this orders/paid row. */
    serverPurchaseRecordedAt: ts("server_purchase_recorded_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    // One refund notice per Stripe refund id. The index is on (org_id, payload ->> 'stripeRefundId'); a model cannot spell the expression, so only its
    // plain column and its predicate are given here, which is what the drift test compares. db/0004_money_r2.sql is authoritative.
    uniqueIndex("cm__outbox_refund_notice_ux").on(t.orgId).where(sql`(topic = 'refunds/create'::text) AND (payload ? 'stripeRefundId'::text)`),
    // db/0011_returns_giftcards.sql: one abandoned-checkout reminder per cart, on (org_id, payload ->> 'cartId'). Modelled like the index above.
    uniqueIndex("cm__outbox_abandoned_cart_ux").on(t.orgId).where(sql`topic = 'checkouts/abandoned'::text`),
    // db/0715_refund_created_once.sql: one refunds/create per refund, on (org_id, payload ->> 'refundId'). Modelled like the indexes above.
    uniqueIndex("cm__outbox_refund_once_ux").on(t.orgId).where(sql`(topic = 'refunds/create'::text) AND (payload ? 'refundId'::text)`),
  ],
);

// ---- Governance (db/0006_governance.sql) -------------------------------------------------------
// The shapes the jsonb columns hold are src/governance/port.ts's; they are `unknown` here so the models do not import the code that uses them.

export const govKeys = base.table(
  "cm__gov_keys",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    kind: text("kind").$type<"person" | "agent">().notNull(),
    role: text("role").$type<"owner" | "staff" | "agent">().notNull(),
    display: text("display").notNull(),
    onBehalfOf: uuid("on_behalf_of"),
    /** The person this key stands for: shared by every key of one person, and by an agent and the person it acts for (db/0023). */
    principalId: uuid("principal_id").notNull(),
    keySha256: text("key_sha256").notNull().unique(),
    /** db/0026, db/0716, db/0868: `customer_pii` and `finance`, and the per-resource staff scopes a `scoped` staff key is limited to (src/governance/keys.ts SCOPES). */
    scopes: text("scopes").array().notNull().default(sql`'{}'`),
    /** db/0868: `legacy_all` (every key before it) reaches what its role opens; `scoped` limits a staff person's key to its resource scopes. */
    permissionMode: text("permission_mode").$type<"legacy_all" | "scoped">().notNull().default("legacy_all"),
    expiresAt: ts("expires_at"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** db/0849: "console" on a key the Console exchange minted, which unbinding its pair or disabling its shop revokes. Null: any other key. */
    authSource: text("auth_source").$type<"console">(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.onBehalfOf], foreignColumns: [t.orgId, t.id] }),
  ],
);

export const govPolicy = base.table(
  "cm__gov_policy",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    rules: jsonb("rules").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  (t) => [primaryKey({ columns: [t.orgId] })],
);

export const govRequests = base.table(
  "cm__gov_requests",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    action: text("action").notNull(),
    returnLineAmounts: jsonb("return_line_amounts").$type<Record<string, string>>(),
    params: jsonb("params").notNull(),
    paramsSha256: text("params_sha256").notNull(),
    movesMoney: boolean("moves_money").notNull(),
    level: smallint("level").notNull(),
    requester: jsonb("requester").notNull(),
    requesterId: text("requester_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").$type<"pending" | "approved" | "rejected" | "executed" | "failed" | "expired" | "outcome_unknown" | "closed">().notNull(),
    executor: text("executor").$type<"commerce" | "base">().notNull(),
    approval: text("approval").$type<"policy" | "self_owner" | "person">(),
    approverId: text("approver_id"),
    decisionNote: text("decision_note"),
    decidedAt: ts("decided_at"),
    reason: text("reason").notNull(),
    claimedAt: ts("claimed_at"),
    /** When a caller first claimed the request to run it. Set once, never moved. */
    firstRunAt: ts("first_run_at"),
    outcome: jsonb("outcome"),
    executionResult: jsonb("execution_result"),
    /** db/0623: the customers the parameters, outcome or result name, set by a trigger. Erasure reads it. */
    subjectCustomerIds: uuid("subject_customer_ids").array(),
    /** db/0623: the structured email values of the parameters, outcome and result, lower case, set by the trigger. Erasure reads it. */
    subjectEmails: text("subject_emails").array(),
    /** db/0623: the one customer the request is about by its own references (else null). */
    subjectOwnerId: uuid("subject_owner_id"),
    baseRequestId: text("base_request_id"),
    /** db/0731: a Base refund request or return receipt's place among the order's refunds and edits, from their sequence (cm__refunds.write_seq), taken under the order's lock. Null on every other request. */
    writeSeq: bigint("write_seq", { mode: "bigint" }),
    /** db/0732: where Base was asked for a refund among the order's money writes: a number from the same sequence, taken under the order's lock before Base is called. */
    askedSeq: bigint("asked_seq", { mode: "bigint" }),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.idempotencyKey),
  ],
);

export const moduleDeliveries = base.table(
  "cm__module_deliveries",
  {
    orgId: uuid("org_id").notNull(),
    module: text("module").notNull(),
    subscription: text("subscription").notNull(),
    outboxId: uuid("outbox_id").notNull(),
    nextAttemptAt: ts("next_attempt_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.module, t.subscription, t.outboxId] }),
    foreignKey({ columns: [t.orgId, t.outboxId], foreignColumns: [outbox.orgId, outbox.id] }).onDelete("cascade"),
  ],
);

export const moduleActionResults = base.table(
  "cm__module_action_results",
  {
    orgId: uuid("org_id").notNull(),
    requestId: uuid("request_id").notNull(),
    body: jsonb("body").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.requestId] }),
    foreignKey({ columns: [t.orgId, t.requestId], foreignColumns: [govRequests.orgId, govRequests.id] }).onDelete("cascade"),
  ],
);

export const govReceipts = base.table(
  "cm__gov_receipts",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    requestId: uuid("request_id"),
    mode: text("mode").$type<"standalone" | "base">().notNull(),
    action: text("action").notNull(),
    event: text("event").$type<"denied" | "requested" | "approved" | "rejected" | "executed" | "failed" | "expired" | "outcome_unknown" | "closed">().notNull(),
    decision: text("decision").$type<"allow" | "needs_approval" | "deny">(),
    requesterId: text("requester_id").notNull(),
    requesterDisplay: text("requester_display").notNull(),
    approverId: text("approver_id"),
    note: text("note"),
    paramsSha256: text("params_sha256").notNull(),
    detail: jsonb("detail"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.requestId], foreignColumns: [govRequests.orgId, govRequests.id] }),
  ],
);

/** The outcome of a governed request that Base has not been told yet (db/0510): one row per request, retried with backoff. Empty in standalone mode. */
export const govOutcomeOutbox = base.table(
  "cm__gov_outcome_outbox",
  {
    orgId: uuid("org_id").notNull(),
    requestId: uuid("request_id").notNull(),
    outcome: jsonb("outcome").notNull(),
    state: text("state").$type<"pending" | "delivered" | "refused" | "closed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    claimId: uuid("claim_id"),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    lastError: text("last_error"),
    deliveredAt: ts("delivered_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.requestId] }),
    foreignKey({ columns: [t.orgId, t.requestId], foreignColumns: [govRequests.orgId, govRequests.id] }),
  ],
);

// ---- discovery and the content model (db/0009_discovery.sql) -------------------------------------

export const menus = base.table(
  "cm__menus",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    handle: text("handle").notNull(),
    title: text("title").notNull(),
    createdAt: ts("created_at").defaultNow(),
    isDefault: boolean("is_default").notNull().default(false),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.handle),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const menuItems = base.table(
  "cm__menu_items",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    menuId: uuid("menu_id").notNull(),
    parentId: uuid("parent_id"),
    position: integer("position").notNull().default(0),
    title: text("title").notNull(),
    type: text("type").$type<MenuItemType>().notNull(),
    resourceId: text("resource_id"),
    url: text("url"),
    tags: text("tags").array().notNull().default(sql`'{}'`),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.menuId], foreignColumns: [menus.orgId, menus.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.parentId], foreignColumns: [t.orgId, t.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const urlRedirects = base.table(
  "cm__url_redirects",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    path: text("path").notNull(),
    target: text("target").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    // The real index is on (org_id, lower(path)); a model cannot spell the expression, so only the plain column is given (what the drift test compares).
    uniqueIndex("cm__url_redirects_path_ux").on(t.orgId),
  ],
);

export const files = base.table(
  "cm__files",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    kind: text("kind").$type<"image" | "generic_file" | "video">().notNull(),
    url: text("url").notNull(),
    alt: text("alt"),
    mimeType: text("mime_type"),
    width: integer("width"),
    height: integer("height"),
    sizeBytes: bigint("size_bytes", { mode: "bigint" }),
    filename: text("filename"),
    version: integer("version").notNull().default(1),
    updatedAt: ts("updated_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const metafieldDefinitions = base.table(
  "cm__metafield_definitions",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    standardTemplateId: text("standard_template_id"),
    ownerType: text("owner_type").$type<MetafieldOwnerType>().notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    type: text("type").notNull(),
    validations: jsonb("validations").$type<unknown[]>().notNull().default(sql`'[]'`),
    /** Product taxonomy category IDs in display order. Empty means unconstrained. */
    categoryIds: text("category_ids").array().notNull().default(sql`'{}'::text[]`),
    storefrontAccess: boolean("storefront_access").notNull().default(true),
    customerAccountAccess: text("customer_account_access").$type<"NONE" | "READ" | "READ_WRITE">().notNull().default("NONE"),
    /** Shopify's pinnedPosition: 1 is the first pinned definition of the owner type, null is unpinned (db/0500). */
    pinnedPosition: integer("pinned_position"),
    /** Shopify's capabilities.uniqueValues (db/0500). */
    uniqueValues: boolean("unique_values").notNull().default(false),
    cartToOrderCopyable: boolean("cart_to_order_copyable").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    /** db/0900: the app that installed this metafield definition (null: merchant-owned). */
    appId: uuid("app_id"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.ownerType, t.namespace, t.key),
    foreignKey({ name: "cm__metafield_definitions_app_fk", columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }).onDelete("set null"),
    index("cm__metafield_definitions_org_app_idx").on(t.orgId, t.appId).where(sql`app_id is not null`),
  ],
);

export const metafields = base.table(
  "cm__metafields",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    ownerType: text("owner_type").$type<MetafieldOwnerType>().notNull(),
    ownerId: uuid("owner_id").notNull(),
    namespace: text("namespace").notNull(),
    key: text("key").notNull(),
    type: text("type").notNull(),
    value: text("value").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.ownerType, t.ownerId, t.namespace, t.key),
  ],
);

export const metaobjectDefinitions = base.table(
  "cm__metaobject_definitions",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    type: text("type").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    displayNameKey: text("display_name_key"),
    fieldDefinitions: jsonb("field_definitions").$type<FieldDefinition[]>().notNull().default(sql`'[]'`),
    storefrontAccess: boolean("storefront_access").notNull().default(true),
    /** Shopify's capabilities.publishable: when false every entry is active (db/0500). */
    publishable: boolean("publishable").notNull().default(true),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.type),
  ],
);

export const metaobjects = base.table(
  "cm__metaobjects",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    definitionId: uuid("definition_id").notNull(),
    handle: text("handle").notNull(),
    fields: jsonb("fields").$type<Record<string, string>>().notNull().default(sql`'{}'`),
    status: text("status").$type<"active" | "draft">().notNull().default("active"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.definitionId], foreignColumns: [metaobjectDefinitions.orgId, metaobjectDefinitions.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.definitionId, t.handle),
  ],
);

export const filterSettings = base.table(
  "cm__filter_settings",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    key: text("key").notNull(),
    position: integer("position").notNull().default(0),
    label: text("label"),
    enabled: boolean("enabled").notNull().default(true),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.key] }),
  ],
);

// ---- db/0008_customers.sql: customer accounts ---------------------------------------------------------------------------------

const customerFk = (t: { orgId: AnyPgColumn; customerId: AnyPgColumn }) =>
  foreignKey({ columns: [t.orgId, t.customerId], foreignColumns: [customers.orgId, customers.id] });

export const customerAddresses = base.table(
  "cm__customer_addresses",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    customerId: uuid("customer_id").notNull(),
    firstName: text("first_name"),
    lastName: text("last_name"),
    company: text("company"),
    address1: text("address1").notNull(),
    address2: text("address2"),
    city: text("city"),
    zoneCode: text("zone_code"),
    countryCode: char("country_code", { length: 2 }).notNull(),
    zip: text("zip"),
    phone: text("phone"),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    customerFk(t),
    uniqueIndex("cm__customer_addresses_default_ux").on(t.orgId, t.customerId).where(sql`is_default`),
  ],
);

export const customerConsents = base.table(
  "cm__customer_consents",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    customerId: uuid("customer_id").notNull(),
    channel: text("channel").$type<"email" | "sms">().notNull(),
    state: text("state").$type<"subscribed" | "unsubscribed" | "pending">().notNull(),
    source: text("source").notNull(),
    consentedAt: ts("consented_at").notNull().defaultNow(),
    // db/0609_sms_consent.sql
    optInLevel: text("opt_in_level"),
    sourceLocationId: uuid("source_location_id"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), customerFk(t)],
);

export const customerInvites = base.table(
  "cm__customer_invites",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    customerId: uuid("customer_id").notNull(),
    requestId: text("request_id").notNull(),
    subject: text("subject"),
    customMessage: text("custom_message"),
    emailStatus: text("email_status").$type<"queued" | "not_configured">().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), customerFk(t)],
);

// db/0614_store_credit.sql
export const storeCreditEntries = base.table(
  "cm__store_credit_entries",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    customerId: uuid("customer_id").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    kind: text("kind").$type<"credit" | "debit">().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    expiresAt: ts("expires_at"),
    creditId: uuid("credit_id"),
    creditKind: text("credit_kind").$type<"credit">(),
    requestId: text("request_id").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    customerFk(t),
    unique("cm__store_credit_entries_pair_key").on(t.orgId, t.id, t.customerId, t.currency, t.kind),
    foreignKey({ name: "cm__store_credit_entries_credit_pair_fkey", columns: [t.orgId, t.creditId, t.customerId, t.currency, t.creditKind], foreignColumns: [t.orgId, t.id, t.customerId, t.currency, t.kind] }).onUpdate("cascade"),
    uniqueIndex("cm__store_credit_credit_request_ux").on(t.orgId, t.requestId).where(sql`kind = 'credit'`),
    uniqueIndex("cm__store_credit_debit_request_ux").on(t.orgId, t.requestId, t.creditId).where(sql`kind = 'debit'`),
  ],
);

export type StoreCreditAllocation = { creditId: string; amountMinor: string };

// db/0873_order_edit_shipping_and_store_credit_checkout.sql
export const storeCreditHolds = base.table(
  "cm__store_credit_holds",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    checkoutId: uuid("checkout_id").notNull(),
    customerId: uuid("customer_id").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    status: text("status").$type<"pending" | "committed" | "released">().notNull().default("pending"),
    orderId: uuid("order_id"),
    allocations: jsonb("allocations").$type<StoreCreditAllocation[]>().notNull().default(sql`'[]'`),
    createdAt: ts("created_at").notNull().defaultNow(),
    closedAt: ts("closed_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.customerId], foreignColumns: [customers.orgId, customers.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    uniqueIndex("cm__store_credit_holds_checkout_ux").on(t.orgId, t.checkoutId),
    index("cm__store_credit_holds_customer_pending_ix").on(t.orgId, t.customerId, t.currency).where(sql`status = 'pending'`),
  ],
);

// db/0613_customer_timeline.sql
export const customerComments = base.table(
  "cm__customer_comments",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    customerId: uuid("customer_id").notNull(),
    author: text("author").notNull(),
    message: text("message").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), customerFk(t)],
);

// db/0612_customer_merges.sql
/** db/0622: who held an email address, and when (a trigger on cm__customers writes it). Whose a stored copy is depends on who held the address when it was written. */
export const customerEmails = base.table(
  "cm__customer_emails",
  {
    orgId: uuid("org_id").notNull(),
    customerId: uuid("customer_id").notNull(),
    email: text("email").notNull(),
    validFrom: ts("valid_from").notNull(),
    validTo: ts("valid_to"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.customerId, t.email, t.validFrom] }), index("cm__customer_emails_email_ix").on(t.orgId, t.email, t.validFrom)],
);

export const customerMerges = base.table(
  "cm__customer_merges",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    requestId: text("request_id").notNull(),
    keptCustomerId: uuid("kept_customer_id").notNull(),
    removedCustomerId: uuid("removed_customer_id").notNull(),
    removedLegacyId: bigint("removed_legacy_id", { mode: "bigint" }).notNull(),
    removedEmail: text("removed_email"),
    status: text("status").$type<"completed">().notNull(),
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.requestId),
    foreignKey({ columns: [t.orgId, t.keptCustomerId], foreignColumns: [customers.orgId, customers.id] }),
  ],
);

export const customerAccountClients = base.table(
  "cm__customer_account_clients",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretSha256: text("client_secret_sha256"),
    redirectUris: jsonb("redirect_uris").$type<string[]>().notNull(),
    /** The scopes this client may be granted, space separated (db/0024). */
    scopes: text("scopes").notNull().default("openid email customer-account-api:full"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.clientId),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const loginCodes = base.table(
  "cm__login_codes",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    email: text("email").notNull(),
    codeSha256: text("code_sha256").notNull(),
    attempts: integer("attempts").notNull().default(0),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
);

export const authCodes = base.table(
  "cm__auth_codes",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    codeSha256: text("code_sha256").notNull(),
    clientId: text("client_id").notNull(),
    customerId: uuid("customer_id").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    codeChallenge: text("code_challenge").notNull(),
    nonce: text("nonce"),
    scope: text("scope").notNull(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), unique().on(t.codeSha256), customerFk(t)],
);

export const customerTokens = base.table(
  "cm__customer_tokens",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    sessionId: uuid("session_id").notNull(),
    customerId: uuid("customer_id").notNull(),
    clientId: text("client_id").notNull(),
    accessSha256: text("access_sha256").notNull(),
    refreshSha256: text("refresh_sha256").notNull(),
    accessExpiresAt: ts("access_expires_at").notNull(),
    refreshExpiresAt: ts("refresh_expires_at").notNull(),
    /** What was granted, space separated; a refresh keeps it (db/0024). */
    scope: text("scope").notNull().default("openid email customer-account-api:full"),
    revokedAt: ts("revoked_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), unique().on(t.accessSha256), unique().on(t.refreshSha256), customerFk(t)],
);

export const privacyRequests = base.table(
  "cm__privacy_requests",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    customerId: uuid("customer_id").notNull(),
    kind: text("kind").$type<"data_request" | "redact">().notNull(),
    requestedBy: text("requested_by").notNull(),
    reason: text("reason"),
    requestedAt: ts("requested_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), customerFk(t)],
);

/** db/0814 stores the effective categories and the shopper's explicit choice separately. */
export type ConsentCategories = { analytics: boolean; marketing: boolean; preferences: boolean; sale_of_data: boolean };
export const consentRecords = base.table(
  "cm__consent_records",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    requestId: uuid("request_id").notNull(),
    schema: text("schema").$type<"archway.consent_record.v1">().notNull(),
    occurredAt: ts("occurred_at").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    shop: text("shop"),
    tenant: text("tenant"),
    clientId: text("client_id"),
    customerId: text("customer_id"),
    action: text("action").$type<"accept_all" | "reject_all" | "custom" | "withdraw" | "load" | "gpc">().notNull(),
    source: text("source").$type<"banner" | "api" | "cookie" | "default">().notNull(),
    categories: jsonb("categories").$type<ConsentCategories>().notNull(),
    choice: jsonb("choice").$type<ConsentCategories>(),
    consentScope: text("consent_scope").$type<"marketing" | "analytics" | "unknown" | "denied">().notNull(),
    region: text("region"),
    regionRule: text("region_rule").notNull(),
    consentModel: text("consent_model").$type<"opt-in" | "opt-out">().notNull(),
    policyRevision: text("policy_revision").notNull(),
    gpc: boolean("gpc").notNull(),
    library: jsonb("library").$type<{ name: string; version: string }>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.requestId),
    index("cm__consent_records_org_client_idx").on(t.orgId, t.clientId, t.receivedAt.desc()).where(sql`${t.clientId} is not null`),
  ],
);

/** Pixel and server-side events (db/0013). Append-only: the database refuses UPDATE, DELETE and TRUNCATE. */
export const events = base.table(
  "cm__events",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    eventId: text("event_id").notNull(),
    name: text("name").notNull(),
    source: text("source").$type<"browser" | "server">().notNull(),
    clientId: text("client_id"),
    sessionId: text("session_id"),
    occurredAt: ts("occurred_at").notNull(),
    receivedAt: ts("received_at").notNull().defaultNow(),
    context: jsonb("context").$type<Record<string, unknown>>().notNull().default(sql`'{}'`),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default(sql`'{}'`),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.source, t.eventId),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

/** One row per outbox row and provider the server-side event port has handled. */
export const serverEventDeliveries = base.table(
  "cm__server_event_deliveries",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    outboxId: uuid("outbox_id").notNull(),
    provider: text("provider").notNull(),
    eventId: text("event_id").notNull(),
    status: text("status").$type<"sent" | "failed" | "skipped">().notNull(),
    attempts: integer("attempts").notNull().default(1),
    lastError: text("last_error"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.outboxId, t.provider] }), foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] })],
);

// ---- subscriptions (db/0012_subscriptions.sql) -------------------------------------------------

export type IntervalUnit = "DAY" | "WEEK" | "MONTH" | "YEAR";
/** An order's financial_status. partially_paid (db/0895): a deposit was captured and payment schedules hold the rest. */
export type FinancialStatus = "pending" | "authorized" | "partially_paid" | "paid" | "partially_refunded" | "refunded" | "voided";
export type AdjustmentType = "none" | "percentage" | "fixed_amount" | "price";
/** Shopify's SellingPlanCategory (db/0895). A subscription recurs; a pre-order or a trial charges part at checkout and the rest later. */
export type PlanCategory = "SUBSCRIPTION" | "PRE_ORDER" | "TRY_BEFORE_YOU_BUY";
/** What checkout charges on a deferred plan: PERCENTAGE in basis points of the line, PRICE in minor units per unit. */
export type CheckoutChargeType = "PERCENTAGE" | "PRICE";
export type BalanceTrigger = "NO_REMAINING_BALANCE" | "EXACT_TIME" | "TIME_AFTER_CHECKOUT";
export type FulfillmentTrigger = "ASAP" | "EXACT_TIME" | "UNKNOWN";
/** One recurring item of a contract, as it was when the shopper subscribed. Money is in minor units, as text. */
export type ContractLine = {
  variantId: string; productId: string; productTitle: string; variantTitle: string; sku: string | null; quantity: number; unitMinor: string;
  requiresShipping: boolean; attributes: Attribute[]; sellingPlanId: string; sellingPlanName: string; sellingPlanLegacyId?: string;
  /**
   * The id of the line's SubscriptionLine gid. Absent on a line no draft has touched: its id is then the contract's legacy id and the line's index
   * (customer-api.ts contractView). A draft gives every line one (the old id for a line the contract had, a uuid for one it adds), so it stays the same.
   */
  lineId?: string;
};
/** A line of a subscription draft: always has its id. */
export type SubscriptionDraftLine = ContractLine & { lineId: string };

/** db/0741: how a contract made through the Admin API ships: Shopify's shipping delivery method, its address and its option's title. */
export type ContractDeliveryMethod = { address: MailingAddress; title: string | null };

/** db/0741: what a draft of a new contract will make. Instants are ISO strings; the card is a cm__customer_payment_methods id. */
export type ContractProposal = {
  pendingDiscount?: { id: string; code: string };
  customerId: string; currency: string; nextBillingAt: string; paymentMethodId: string;
  billingInterval: IntervalUnit; billingIntervalCount: number; deliveryInterval: IntervalUnit; deliveryIntervalCount: number;
  deliveryMethod: ContractDeliveryMethod | null;
};

export const sellingPlanGroups = base.table(
  "cm__selling_plan_groups",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    name: text("name").notNull(),
    appName: text("app_name"),
    optionNames: text("option_names").array().notNull().default(sql`'{}'`),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    /** db/0807: the app that owns the group. Null is the shop's. A contract a checkout makes from the group's plans is the app's (contract-create.ts). */
    appId: uuid("app_id"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }), primaryKey({ columns: [t.orgId, t.id] }), unique().on(t.orgId, t.legacyId),
    // db/0807 clears only app_id (ON DELETE SET NULL (app_id)), which Drizzle cannot express; the drift test compares the action, not its columns.
    foreignKey({ name: "cm__selling_plan_groups_app_fk", columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }).onDelete("set null"),
    index("cm__selling_plan_groups_org_app_idx").on(t.orgId, t.appId).where(sql`app_id is not null`),
  ],
);

export const sellingPlans = base.table(
  "cm__selling_plans",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    groupId: uuid("group_id").notNull(),
    position: integer("position").notNull().default(0),
    name: text("name").notNull(),
    description: text("description"),
    optionValues: text("option_values").array().notNull().default(sql`'{}'`),
    /** Null on a pre-order or a trial (db/0895); a subscription always has all four. */
    billingInterval: text("billing_interval").$type<IntervalUnit>(),
    billingIntervalCount: integer("billing_interval_count"),
    deliveryInterval: text("delivery_interval").$type<IntervalUnit>(),
    deliveryIntervalCount: integer("delivery_interval_count"),
    adjustmentType: text("adjustment_type").$type<AdjustmentType>().notNull().default("none"),
    adjustmentValue: bigint("adjustment_value", { mode: "bigint" }).notNull().default(0n),
    trialDays: integer("trial_days").notNull().default(0),
    version: integer("version").notNull().default(1),
    category: text("category").$type<PlanCategory>().notNull().default("SUBSCRIPTION"),
    checkoutChargeType: text("checkout_charge_type").$type<CheckoutChargeType>().notNull().default("PERCENTAGE"),
    /** Null on a subscription. */
    checkoutChargeValue: bigint("checkout_charge_value", { mode: "bigint" }),
    remainingBalanceChargeTrigger: text("remaining_balance_charge_trigger").$type<BalanceTrigger>(),
    remainingBalanceChargeExactTime: ts("remaining_balance_charge_exact_time"),
    remainingBalanceChargeAfterDays: integer("remaining_balance_charge_after_days"),
    fulfillmentTrigger: text("fulfillment_trigger").$type<FulfillmentTrigger>(),
    fulfillmentExactTime: ts("fulfillment_exact_time"),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.groupId], foreignColumns: [sellingPlanGroups.orgId, sellingPlanGroups.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
  ],
);

export const sellingPlanGroupProducts = base.table(
  "cm__selling_plan_group_products",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    groupId: uuid("group_id").notNull(),
    productId: uuid("product_id").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.groupId], foreignColumns: [sellingPlanGroups.orgId, sellingPlanGroups.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.groupId, t.productId] }),
  ],
);

export const sellingPlanGroupVariants = base.table(
  "cm__selling_plan_group_variants",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    groupId: uuid("group_id").notNull(),
    variantId: uuid("variant_id").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.groupId], foreignColumns: [sellingPlanGroups.orgId, sellingPlanGroups.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("cascade"),
    primaryKey({ columns: [t.orgId, t.groupId, t.variantId] }),
  ],
);

export const subscriptionContracts = base.table(
  "cm__subscription_contracts",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    billingEngine: text("billing_engine").notNull().default("stripe_billing"),
    providerSubscriptionId: text("provider_subscription_id"),
    providerCustomerId: text("provider_customer_id"),
    providerPaymentMethodId: text("provider_payment_method_id"),
    providerPaymentMethodSyncedAt: ts("provider_payment_method_synced_at"),
    customerPaymentMethodId: uuid("customer_payment_method_id"),
    billingRevision: integer("billing_revision").notNull().default(1),
    nextCycleIndex: integer("next_cycle_index").notNull().default(0),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    customerId: uuid("customer_id").notNull(),
    status: text("status").$type<"active" | "paused" | "cancelled" | "expired" | "failed">().notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    /** db/0858: frozen once the contract exists. */
    taxesIncluded: boolean("taxes_included").notNull().default(false),
    stripeSubscriptionId: text("stripe_subscription_id"),
    stripeCustomerId: text("stripe_customer_id"),
    /** db/0741: null for a contract made through the Admin API (subscriptionContractCreate), which no checkout started. */
    checkoutId: uuid("checkout_id"),
    originOrderId: uuid("origin_order_id"),
    billingInterval: text("billing_interval").$type<IntervalUnit>().notNull(),
    billingIntervalCount: integer("billing_interval_count").notNull(),
    deliveryInterval: text("delivery_interval").$type<IntervalUnit>().notNull(),
    deliveryIntervalCount: integer("delivery_interval_count").notNull(),
    lines: jsonb("lines").$type<ContractLine[]>().notNull(),
    deliveryPriceMinor: bigint("delivery_price_minor", { mode: "bigint" }).notNull().default(0n),
    note: text("note"),
    nextBillingAt: ts("next_billing_at"),
    skippedDates: timestamp("skipped_dates", { withTimezone: true, mode: "date" }).array().notNull().default(sql`'{}'`),
    pausedAt: ts("paused_at"),
    cancelledAt: ts("cancelled_at"),
    lastPaymentStatus: text("last_payment_status").$type<"succeeded" | "failed">(),
    lastBillingError: text("last_billing_error"),
    cyclesBilled: integer("cycles_billed").notNull().default(0),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    /** db/0741: where the contract ships. Null inherits the checkout's origin order. */
    deliveryMethod: jsonb("delivery_method").$type<ContractDeliveryMethod | null>(),
    /** db/0789: the contract's own attributes, each renewal order's. Null on a contract made before 0789: it reads its origin order's (src/subscriptions/custom-attributes.ts). */
    customAttributes: jsonb("custom_attributes").$type<Attribute[] | null>(),
    /** db/0788: the Stripe id of the card the subscription is billed to (its default_payment_method). Null when it is not known. */
    stripePaymentMethodId: text("stripe_payment_method_id"),
    /** db/0788: the time of what last set stripePaymentMethodId (a Stripe event or read, or the contract's creation). Null until then. */
    stripePaymentMethodSyncedAt: ts("stripe_payment_method_synced_at"),
    /** db/0807: the app that owns the contract and may change it. Null is the shop's: no app may (src/subscriptions/ownership.ts). */
    appId: uuid("app_id"),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({ name: "cm__subscription_contracts_app_fk", columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }).onDelete("set null"),
    index("cm__subscription_contracts_org_app_idx").on(t.orgId, t.appId).where(sql`app_id is not null`),
    foreignKey({ columns: [t.orgId, t.customerId], foreignColumns: [customers.orgId, customers.id] }),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }),
    foreignKey({ columns: [t.orgId, t.originOrderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.stripeSubscriptionId),
    uniqueIndex("cm_contract_engine_ux").on(t.orgId, t.id, t.billingEngine),
    uniqueIndex("cm__subscription_contracts_provider_sub_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerSubscriptionId)
      .where(sql`provider_subscription_id IS NOT NULL`),
    index("cm__subscription_contracts_origin_order_ix").on(t.orgId, t.originOrderId, t.legacyId.desc())
      .where(sql`origin_order_id IS NOT NULL`),
    index("cm__subscription_contracts_mit_due_ix").on(t.orgId, t.nextBillingAt, t.id)
      .where(sql`billing_engine = 'archway_mit' AND status = 'active' AND next_billing_at IS NOT NULL`),
    ...paymentRoute("cm_subscription_contract", t),
    check("cm_contract_engine_domain", sql`billing_engine IN ('stripe_billing', 'archway_mit')`),
  ],
);

/** db/0737_subscription_drafts.sql: a contract's draft (Shopify's SubscriptionDraft). Its edits touch only this row; a commit writes it to the contract. */
export const subscriptionDrafts = base.table(
  "cm__subscription_drafts",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    billingEngine: text("billing_engine"),
    providerRestoreDueAt: ts("provider_restore_due_at"),
    expectedBillingRevision: integer("expected_billing_revision"),
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    /** Null while the draft is of a contract not made yet (db/0741): its commit makes the contract and sets this. */
    contractId: uuid("contract_id"),
    baseVersion: integer("base_version").notNull(),
    /** db/0804: digest of the existing contract's draft-editable content at open. */
    baseDigest: text("base_digest"),
    status: text("status").$type<"open" | "committed">().notNull(),
    note: text("note"),
    deliveryPriceMinor: bigint("delivery_price_minor", { mode: "bigint" }).notNull(),
    lines: jsonb("lines").$type<SubscriptionDraftLine[]>().notNull(),
    removedLines: jsonb("removed_lines").$type<SubscriptionDraftLine[]>().notNull().default(sql`'[]'`),
    /** db/0741: the contract a subscriptionContractCreate draft will make. Null on a draft of an existing contract. */
    proposal: jsonb("proposal").$type<ContractProposal | null>(),
    /** db/0789: the contract's attributes as the draft leaves them. Null on a draft opened before 0789 (or of a contract that reads its origin order's): its commit leaves the contract's. */
    customAttributes: jsonb("custom_attributes").$type<Attribute[] | null>(),
    /** db/0805: staged shipping address and option. Null leaves the delivery method unchanged. */
    deliveryMethod: jsonb("delivery_method").$type<ContractDeliveryMethod | null>(),
    /** db/0804: the status the commit moves the contract to (its pause, resume or cancel). Null: it leaves the status as it is. Not `status` above, the draft's own. */
    contractStatus: text("contract_status").$type<"active" | "paused" | "cancelled" | null>(),
    /** db/0804: the attempt that sent the staged change to Stripe and left its outcome unknown. */
    statusChangeSentAttempt: integer("status_change_sent_attempt"),
    /** db/0804: the next billing date the commit sets on the contract. Null: it leaves the date as it is. */
    nextBillingAt: ts("next_billing_at"),
    /** db/0742: the contract discounts (cm__subscription_discounts) this draft takes off at its commit. */
    removedDiscountIds: uuid("removed_discount_ids").array().notNull().default(sql`'{}'`),
    /**
     * db/0746: commits of this draft that began and did not give their attempt back (one that asks Stripe for nothing does): the Stripe keys of a new
     * contract's subscription, and of an existing contract's status or next billing date change, carry it.
     */
    createAttempt: integer("create_attempt").notNull().default(0),
    /** db/0744: a failed commit owes Stripe the contract's state; cleared when it is sent. */
    stripeRestoreDueAt: ts("stripe_restore_due_at"),
    committedAt: ts("committed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /** db/0807: the app that opened the draft. Null: a person's. Only that app may edit or commit it, and only while it owns the contract. */
    appId: uuid("app_id"),
  },
  (t) => [
    foreignKey({ name: "cm__subscription_drafts_app_fk", columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }).onDelete("set null"),
    index("cm__subscription_drafts_org_app_idx").on(t.orgId, t.appId).where(sql`app_id is not null`),
    foreignKey({ columns: [t.orgId, t.contractId], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    index("cm__subscription_drafts_contract_ix").on(t.orgId, t.contractId),
    ...paymentRoute("cm_subscription_draft", t),
  ],
);

/** db/0742: what a subscription discount takes off one line of a contract each cycle, by the line's id (contractLineIds). Minor units as a decimal string. */
export type SubscriptionDiscountAllocation = { lineId: string; amountMinor: string };

/**
 * db/0742: a shop discount code on a subscription contract. A draft applies it (pending); the draft's commit puts it on the contract and on Stripe
 * (active); a later draft's commit takes it off (removed). `terms`: the code as the pricing engine read it when it was applied (src/subscriptions/discounts.ts).
 */
export const subscriptionDiscounts = base.table(
  "cm__subscription_discounts",
  {
    billingEngine: text("billing_engine"),
    providerCouponId: text("provider_coupon_id"),
    providerDetachedAt: ts("provider_detached_at"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    contractId: uuid("contract_id").notNull(),
    draftId: uuid("draft_id").notNull(),
    discountCodeId: uuid("discount_code_id").notNull(),
    code: text("code").notNull(),
    terms: jsonb("terms").$type<Record<string, unknown>>().notNull(),
    recurringCycleLimit: integer("recurring_cycle_limit").notNull(),
    usageCount: integer("usage_count").notNull().default(0),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    allocations: jsonb("allocations").$type<SubscriptionDiscountAllocation[]>().notNull(),
    stripeCouponId: text("stripe_coupon_id"),
    status: text("status").$type<"pending" | "active" | "removed">().notNull(),
    spentAt: ts("spent_at"),
    stripeDetachedAt: ts("stripe_detached_at"),
    committedAt: ts("committed_at"),
    removedAt: ts("removed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId, t.contractId], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id] }),
    foreignKey({ columns: [t.orgId, t.draftId], foreignColumns: [subscriptionDrafts.orgId, subscriptionDrafts.id] }),
    foreignKey({ columns: [t.orgId, t.discountCodeId], foreignColumns: [discountCodes.orgId, discountCodes.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    index("cm__subscription_discounts_contract_ix").on(t.orgId, t.contractId),
    uniqueIndex("cm__subscription_discounts_one_active").on(t.orgId, t.contractId).where(sql`status = 'active'`),
  ],
);

export const subscriptionSkips = base.table(
  "cm__subscription_skips",
  {
    orgId: uuid("org_id").notNull(),
    requestId: text("request_id").notNull(),
    contractId: uuid("contract_id").notNull(),
    skippedAt: ts("skipped_at").notNull(),
    nextBillingAt: ts("next_billing_at").notNull(),
    resumesAt: ts("resumes_at").notNull(),
    completedAt: ts("completed_at"),
    /** db/0745: the subscriptionBillingCycleUnskip request that gives this skip back. */
    unskipRequestId: text("unskip_request_id"),
    /** db/0745: that unskip is in progress (Stripe may be changing): a skip or another unskip of the contract waits for it to clear. */
    unskipStartedAt: ts("unskip_started_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.requestId] }),
    foreignKey({ columns: [t.orgId, t.contractId], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id] }),
    uniqueIndex("cm__subscription_skips_pending_ux").on(t.orgId, t.contractId).where(sql`${t.completedAt} is null`),
    index("cm__subscription_skips_resume_ix").on(t.orgId, t.contractId, t.resumesAt),
  ],
);

/** db/0924. A job pins its selection before the first separately governed attempt. */
export type BulkCycleTarget = { engine: string; version: number; expectedAt: string; invoiceId: string | null };
export type BulkCycleItem = { contractId: string; cycleIndex: number; bulkTarget: BulkCycleTarget };
export const subscriptionCycleBatches = base.table(
  "cm__subscription_cycle_batches",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    requesterId: text("requester_id").notNull(),
    keyDigest: text("key_digest").notNull(),
    intentDigest: text("intent_digest").notNull(),
    items: jsonb("items").$type<BulkCycleItem[]>().notNull(),
    refusedKeys: text("refused_keys").array().notNull().default(sql`'{}'`),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [unique().on(t.orgId, t.requesterId, t.keyDigest)],
);

/** db/0743_subscription_cycle_charges.sql: a billing cycle claimed by subscriptionBillingAttemptCreate, one per (contract, cycle index) and per invoice. */
export const subscriptionCycleCharges = base.table(
  "cm__subscription_cycle_charges",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    billingEngine: text("billing_engine").notNull().default("stripe_billing"),
    providerInvoiceId: text("provider_invoice_id"),
    providerPaymentId: text("provider_payment_id"),
    claimState: text("claim_state"),
    claimFence: integer("claim_fence").notNull().default(0),
    leaseUntil: ts("lease_until"),
    billingRevision: integer("billing_revision"),
    snapshotId: uuid("snapshot_id"),
    attemptNumber: integer("attempt_number").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    contractId: uuid("contract_id").notNull(),
    cycleIndex: integer("cycle_index").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    originTime: ts("origin_time"),
    stripeInvoiceId: text("stripe_invoice_id"),
    payErrorCode: text("pay_error_code"),
    payDeclineCode: text("pay_decline_code"),
    payErrorMessage: text("pay_error_message"),
    /** db/0747: when this claim's pay call (attempt 0) was started, and when it ended with no answer. */
    paySentAt: ts("pay_sent_at"),
    payUnansweredAt: ts("pay_unanswered_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_subscription_cycle_charges_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.contractId], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id] }),
    unique().on(t.orgId, t.contractId, t.cycleIndex),
    unique().on(t.orgId, t.contractId, t.stripeInvoiceId),
    uniqueIndex("cm__cycle_charges_provider_invoice_ux").on(t.orgId, t.contractId, t.providerInvoiceId)
      .where(sql`provider_invoice_id IS NOT NULL`),
    index("cm__cycle_charges_mit_due_ix").on(t.orgId, t.claimState, t.nextAttemptAt)
      .where(sql`billing_engine = 'archway_mit'`),
    index("cm__cycle_charges_mit_sent_lease_ix").on(t.orgId, t.leaseUntil)
      .where(sql`billing_engine = 'archway_mit' AND claim_state = 'sent' AND lease_until IS NOT NULL`),
    ...paymentRoute("cm_subscription_cycle_charge", t),
    check("cm_cycle_engine_domain", sql`billing_engine IN ('stripe_billing', 'archway_mit')`),
    foreignKey({ name: "cm_cycle_engine_fk", columns: [t.orgId, t.contractId, t.billingEngine], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id, subscriptionContracts.billingEngine] }),
  ],
);

/** db/0747: attempt n >= 1 of a claimed cycle, made by a call with a new key after the attempt before it was declined or failed. */
export const subscriptionCycleChargeAttempts = base.table(
  "cm__subscription_cycle_charge_attempts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    claimId: uuid("claim_id").notNull(),
    contractId: uuid("contract_id").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    originTime: ts("origin_time"),
    paySentAt: ts("pay_sent_at"),
    payUnansweredAt: ts("pay_unanswered_at"),
    payErrorCode: text("pay_error_code"),
    payDeclineCode: text("pay_decline_code"),
    payErrorMessage: text("pay_error_message"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.claimId], foreignColumns: [subscriptionCycleCharges.orgId, subscriptionCycleCharges.id] }),
    foreignKey({ columns: [t.orgId, t.contractId], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id] }),
    unique().on(t.orgId, t.claimId, t.attemptNumber),
    unique().on(t.orgId, t.claimId, t.idempotencyKey),
    index("cm__subscription_cycle_charge_attempts_contract_ix").on(t.orgId, t.contractId),
  ],
);

export const subscriptionBillingAttempts = base.table(
  "cm__subscription_billing_attempts",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    billingEngine: text("billing_engine").notNull().default("stripe_billing"),
    providerInvoiceId: text("provider_invoice_id"),
    providerPaymentId: text("provider_payment_id"),
    cycleChargeId: uuid("cycle_charge_id"),
    attemptNumber: integer("attempt_number"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    contractId: uuid("contract_id").notNull(),
    eventId: text("event_id").notNull(),
    stripeInvoiceId: text("stripe_invoice_id"),
    status: text("status").$type<"success" | "failure" | "challenged" | "dispatching">().notNull(),
    orderId: uuid("order_id"),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    errorCode: text("error_code"),
    /** Stripe's decline code (insufficient_funds), from the payment intent's last_payment_error; error_code is that error's code (card_declined). */
    declineCode: text("decline_code"),
    errorMessage: text("error_message"),
    attemptedAt: ts("attempted_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_subscription_billing_attempts_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    foreignKey({ columns: [t.orgId, t.contractId], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    index("cm__billing_attempts_renewal_invoice").on(t.orgId, t.orderId, t.stripeInvoiceId).where(sql`${t.status} = 'success'`),
    unique().on(t.orgId, t.eventId),
    uniqueIndex("cm__billing_attempts_one_in_flight_ux").on(t.orgId, t.cycleChargeId)
      .where(sql`status = 'dispatching' AND cycle_charge_id IS NOT NULL`),
    uniqueIndex("cm__billing_attempts_claim_success_ux").on(t.orgId, t.cycleChargeId)
      .where(sql`status = 'success' AND cycle_charge_id IS NOT NULL`),
    index("cm__billing_attempts_renewal_provider_invoice_ix").on(t.orgId, t.orderId, t.providerInvoiceId)
      .where(sql`status = 'success' AND provider_invoice_id IS NOT NULL`),
    ...paymentRoute("cm_subscription_billing_attempt", t),
    check("cm_attempt_engine_domain", sql`billing_engine IN ('stripe_billing', 'archway_mit')`),
    foreignKey({ name: "cm_attempt_engine_fk", columns: [t.orgId, t.contractId, t.billingEngine], foreignColumns: [subscriptionContracts.orgId, subscriptionContracts.id, subscriptionContracts.billingEngine] }),
  ],
);

/** db/0735_customer_payment_methods.sql: a customer's saved card (Shopify's CustomerPaymentMethod), from Stripe's payment_method events. Card summary only. */
export const customerPaymentMethods = base.table(
  "cm__customer_payment_methods",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerPaymentMethodId: text("provider_payment_method_id"),
    providerCustomerId: text("provider_customer_id"),
    providerMandateRef: text("provider_mandate_ref"),
    networkTxId: text("network_tx_id"),
    schemeRef: text("scheme_ref"),
    consentId: uuid("consent_id"),
    mitEligible: boolean("mit_eligible").notNull().default(false),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    customerId: uuid("customer_id").notNull(),
    stripePaymentMethodId: text("stripe_payment_method_id"),
    stripeCustomerId: text("stripe_customer_id"),
    brand: text("brand").notNull(),
    last4: text("last4").notNull(),
    expMonth: integer("exp_month").notNull(),
    expYear: integer("exp_year").notNull(),
    cardholderName: text("cardholder_name"),
    revokedAt: ts("revoked_at"),
    revokedReason: text("revoked_reason").$type<"MANUALLY_REVOKED">(),
    createdAt: ts("created_at").notNull(),
    updatedAt: ts("updated_at").notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    check("cm_required_customer_id_w2", sql`CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_customer_id IS NOT NULL ELSE stripe_customer_id IS NOT NULL END`),
    check("cm_required_payment_method_id_w2", sql`CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_payment_method_id IS NOT NULL ELSE stripe_payment_method_id IS NOT NULL END`),
    check("cm_customer_payment_methods_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    foreignKey({ columns: [t.orgId, t.customerId], foreignColumns: [customers.orgId, customers.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.stripePaymentMethodId),
    index("cm__customer_payment_methods_customer_ix").on(t.orgId, t.customerId, t.createdAt),
    uniqueIndex("cm__customer_pm_provider_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerPaymentMethodId)
      .where(sql`provider_payment_method_id IS NOT NULL`),
    ...paymentRoute("cm_customer_payment_method", t),
  ],
);

/** db/0170_payment_attempts.sql: one row per failed payment attempt of a checkout, from Stripe's `payment_intent.payment_failed`. */
export const paymentAttempts = base.table(
  "cm__payment_attempts",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerPaymentId: text("provider_payment_id"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    checkoutId: uuid("checkout_id").notNull(),
    orderId: uuid("order_id"),
    eventId: text("event_id").notNull(),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    status: text("status").$type<"failed">().notNull(),
    errorCode: text("error_code"),
    declineCode: text("decline_code"),
    errorMessage: text("error_message"),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    terminal: boolean("terminal").notNull().default(false),
    attemptedAt: ts("attempted_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_required_payment_intent_id_w2", sql`CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_payment_id IS NOT NULL ELSE stripe_payment_intent_id IS NOT NULL END`),
    check("cm_payment_attempts_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.eventId),
    ...paymentRoute("cm_payment_attempt", t),
  ],
);

/** db/0172_scheduled_publishing.sql: a go-live already announced to the storefront (see src/ops/publish-job.ts). */
export const publishAnnouncements = base.table(
  "cm__publish_announcements",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    resourceType: text("resource_type").$type<"product" | "collection" | "page" | "blog" | "article">().notNull(),
    resourceId: uuid("resource_id").notNull(),
    publishedAt: ts("published_at").notNull(),
    announcedAt: ts("announced_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.resourceType, t.resourceId, t.publishedAt] })],
);

/** db/0171_reconcile_runs.sql: one row per shop per run of the daily Stripe reconcile. */
export const reconcileRuns = base.table(
  "cm__reconcile_runs",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    ranAt: ts("ran_at").notNull().defaultNow(),
    sinceAt: ts("since_at").notNull(),
    untilAt: ts("until_at").notNull(),
    environment: text("environment").notNull(),
    sessions: integer("sessions").notNull(),
    charges: integer("charges").notNull(),
    orders: integer("orders").notNull(),
    differenceCount: integer("difference_count").notNull(),
    differences: jsonb("differences").$type<{ kind: string; ref: string; detail: string }[]>().notNull().default(sql`'[]'`),
    /** db/0600_reconcile_findings.sql: a run starts `running` and is walked a page at a time (`cursor`); only a `complete` run counts as a finished check. */
    status: text("status").$type<"running" | "complete" | "failed">().notNull().default("complete"),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    cursor: jsonb("cursor").$type<ReconcileCursor | null>(),
    leasedUntil: timestamp("leased_until", { withTimezone: true }),
    startedBy: text("started_by").$type<"cron" | "owner">().notNull().default("cron"),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), uniqueIndex("cm__reconcile_runs_running_ux").on(t.orgId).where(sql`status = 'running'`)],
);

/** db/0626_reconcile_schedule.sql: when the hourly payments check last attempted each shop, so the next call starts with the shop waited longest. */
export const shopCronSchedule = base.table("cm__shop_cron_schedule", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId, { onDelete: "cascade" }),
  job: text("job").notNull(),
  attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull(),
}, table => [primaryKey({ columns: [table.orgId, table.job] })]);

export const reconcileSchedule = base.table("cm__reconcile_schedule", {
  orgId: uuid("org_id").primaryKey().references(() => shops.orgId, { onDelete: "cascade" }),
  attemptedAt: ts("attempted_at").notNull(),
});

/** Where a run stopped: the list it is in, the last row or Stripe id it finished, what it counted so far, and how many calls in a row hit a Stripe error. */
export type ReconcileCursor = {
  phase: "orders" | "sessions" | "charges" | "refunds" | "disputes";
  after: string | null;
  fails: number;
  counted: { sessions: number; charges: number; orders: number };
  /** The payment intents of the orphan sessions found so far: the charge phase leaves their charges out, so one unpaired payment is one finding. */
  orphanIntents?: string[];
  /** The orders that the window's refunds and disputes belong to (found in the `refunds` and `disputes` phases), read by the `orders` phase whatever their age. */
  discovered?: string[];
  /** What the cursor was when a call last took the run, and how many calls in a row took it at that same place. A run that stays put is given up. */
  mark?: { phase: string; after: string | null };
  stalls?: number;
};

/** db/0600_reconcile_findings.sql: one difference between Stripe and an order, kept from when it was first seen until a run finds the two sides equal. Never deleted. */
export const reconcileFindings = base.table(
  "cm__reconcile_findings",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerMinor: bigint("provider_minor", { mode: "bigint" }),
    providerStatus: text("provider_status"),
    providerPaymentId: text("provider_payment_id"),
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    identity: text("identity").notNull(),
    kind: text("kind").notNull(),
    orderId: uuid("order_id"),
    subjectRef: text("subject_ref").notNull().default(""),
    /** db/0602: the payment intent of a payment no order owns (a session's or a charge's), so an order that books it later as an edit's payment closes the finding. */
    paymentIntent: text("payment_intent"),
    commerceMinor: bigint("commerce_minor", { mode: "bigint" }),
    stripeMinor: bigint("stripe_minor", { mode: "bigint" }),
    commerceStatus: text("commerce_status"),
    stripeStatus: text("stripe_status"),
    currency: char("currency", { length: 3 }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    firstRunId: uuid("first_run_id").notNull(),
    lastRunId: uuid("last_run_id").notNull(),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    dismissedById: text("dismissed_by_id"),
    dismissedByName: text("dismissed_by_name"),
    dismissedReason: text("dismissed_reason"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    // The same difference seen twice is one open finding; resolved rows are history.
    uniqueIndex("cm__reconcile_findings_open_ux").on(t.orgId, t.identity).where(sql`resolved_at is null`),
    ...paymentRoute("cm_reconcile_finding", t),
  ],
);

// ---- UCP platforms (db/0480_ucp_platforms.sql) ---------------------------------------------------------

/** A public key a platform signs UCP requests with: a JWK without private members. */
export type PlatformKey = { kid: string; kty: "EC" | "OKP"; crv: "P-256" | "P-384" | "Ed25519"; x: string; y?: string; alg?: string; use?: string };

/** The agent apps a shop has approved to sign UCP requests. The shop keeps their public keys itself, so verifying a signature fetches nothing. */
export const ucpPlatforms = base.table(
  "cm__ucp_platforms",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    profileUrl: text("profile_url").notNull(),
    keys: jsonb("keys").$type<PlatformKey[]>().notNull(),
    status: text("status").$type<"active" | "revoked">().notNull().default("active"),
    createdAt: ts("created_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__ucp_platforms_active_profile").on(t.orgId, t.profileUrl).where(sql`status = 'active'`),
  ],
);

/** Which platform made a cart through UCP create_cart with a verified signature. Written once with the cart and never changed. */
export const ucpCartOrigins = base.table(
  "cm__ucp_cart_origins",
  {
    orgId: uuid("org_id").notNull(),
    cartId: uuid("cart_id").notNull(),
    platformId: uuid("platform_id").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.cartId] }),
    foreignKey({ columns: [t.orgId, t.cartId], foreignColumns: [carts.orgId, carts.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.platformId], foreignColumns: [ucpPlatforms.orgId, ucpPlatforms.id] }),
  ],
);

// ---- Returns, gift cards (db/0011_returns_giftcards.sql) -------------------------------------------

export type ReturnStatus = "requested" | "open" | "declined" | "closed" | "canceled";
export type ReturnReason = "color" | "defective" | "not_as_described" | "other" | "size_too_large" | "size_too_small" | "style" | "unknown" | "unwanted" | "wrong_item";
export type DeclineReason = "final_sale" | "return_period_ended" | "other";
export type ReturnSource = "admin" | "customer_portal";
export type SettlementDirection = "charge" | "refund";
export type SettlementMethod = "saved_payment_method" | "payment_link" | "refund";
export type SettlementStatus = "pending" | "succeeded" | "failed";

export const returnPolicies = base.table(
  "cm__return_policies",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    returnWindowDays: integer("return_window_days").notNull().default(30),
    finalSaleTags: text("final_sale_tags").array().notNull().default(sql`'{final-sale,final_sale}'`),
    restockingFeePercent: numeric("restocking_fee_percent", { precision: 5, scale: 2 }).notNull().default("0"),
    freeReturnShipping: boolean("free_return_shipping").notNull().default(true),
    returnShippingFeeMinor: bigint("return_shipping_fee_minor", { mode: "bigint" }).notNull().default(0n),
    allowExchanges: boolean("allow_exchanges").notNull().default(true),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const returns = base.table(
  "cm__returns",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    orderId: uuid("order_id").notNull(),
    number: integer("number").notNull(),
    status: text("status").$type<ReturnStatus>().notNull(),
    source: text("source").$type<ReturnSource>().notNull().default("admin"),
    note: text("note"),
    requestedBy: text("requested_by").notNull(),
    declineReason: text("decline_reason").$type<DeclineReason>(),
    declineNote: text("decline_note"),
    returnShippingFeeMinor: bigint("return_shipping_fee_minor", { mode: "bigint" }).notNull().default(0n),
    restockingFeeMinor: bigint("restocking_fee_minor", { mode: "bigint" }).notNull().default(0n),
    exchangeTotalMinor: bigint("exchange_total_minor", { mode: "bigint" }).notNull().default(0n),
    returnValueMinor: bigint("return_value_minor", { mode: "bigint" }).notNull().default(0n),
    netDifferenceMinor: bigint("net_difference_minor", { mode: "bigint" }).notNull().default(0n),
    requestedAt: ts("requested_at").notNull().defaultNow(),
    approvedAt: ts("approved_at"),
    declinedAt: ts("declined_at"),
    closedAt: ts("closed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.orderId, t.number),
    unique().on(t.orgId, t.orderId, t.id),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
  ],
);

export const returnLines = base.table(
  "cm__return_lines",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    returnId: uuid("return_id").notNull(),
    orderId: uuid("order_id").notNull(),
    orderLineId: uuid("order_line_id").notNull(),
    fulfillmentId: uuid("fulfillment_id"),
    quantity: integer("quantity").notNull(),
    creditMinor: bigint("credit_minor", { mode: "bigint" }),
    creditTaxMinor: bigint("credit_tax_minor", { mode: "bigint" }),
    originalQuantity: integer("original_quantity"),
    originalCreditMinor: bigint("original_credit_minor", { mode: "bigint" }),
    originalCreditTaxMinor: bigint("original_credit_tax_minor", { mode: "bigint" }),
    reason: text("reason").$type<ReturnReason>().notNull(),
    customerNote: text("customer_note"),
    restockingFeePercent: numeric("restocking_fee_percent", { precision: 5, scale: 2 }).notNull().default("0"),
    restockingFeeMinor: bigint("restocking_fee_minor", { mode: "bigint" }).notNull().default(0n),
    receivedQuantity: integer("received_quantity").notNull().default(0),
    restockedQuantity: integer("restocked_quantity").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.returnId, t.orderLineId),
    foreignKey({
      name: "cm__return_lines_shipment_fk",
      columns: [t.orgId, t.fulfillmentId, t.orderLineId],
      foreignColumns: [fulfillmentLines.orgId, fulfillmentLines.fulfillmentId, fulfillmentLines.orderLineId],
    }),
    foreignKey({ columns: [t.orgId, t.orderId, t.returnId], foreignColumns: [returns.orgId, returns.orderId, returns.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.orderLineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
  ],
);

export type ReturnDispositionType = "RESTOCKED" | "NOT_RESTOCKED" | "MISSING" | "PROCESSING_REQUIRED";

export const returnDispositions = base.table(
  "cm__return_dispositions",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    returnLineItemId: uuid("return_line_item_id").notNull(),
    deliveryLineId: uuid("delivery_line_id"),
    resolvesDispositionId: uuid("resolves_disposition_id"),
    requestId: uuid("request_id").notNull(),
    position: integer("position").notNull(),
    quantity: integer("quantity").notNull(),
    dispositionType: text("disposition_type").$type<ReturnDispositionType>().notNull(),
    locationId: uuid("location_id"),
    createdAt: ts("created_at").notNull().default(sql`statement_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.requestId, t.position),
    index("cm__return_dispositions_line_ix").on(t.orgId, t.returnLineItemId),
    foreignKey({ name: "cm__return_dispositions_resolves_fk", columns: [t.orgId, t.resolvesDispositionId], foreignColumns: [t.orgId, t.id] }),
    foreignKey({ name: "cm__return_dispositions_delivery_line_fk", columns: [t.orgId, t.deliveryLineId, t.returnLineItemId],
      foreignColumns: [reverseDeliveryLines.orgId, reverseDeliveryLines.id, reverseDeliveryLines.returnLineItemId] }),
    foreignKey({ columns: [t.orgId, t.returnLineItemId], foreignColumns: [returnLines.orgId, returnLines.id] }),
    foreignKey({ columns: [t.orgId, t.requestId], foreignColumns: [govRequests.orgId, govRequests.id] }),
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
  ],
);

export const reverseDeliveries = base.table(
  "cm__reverse_deliveries",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    returnId: uuid("return_id").notNull(),
    reverseFulfillmentOrderId: uuid("reverse_fulfillment_order_id").notNull(),
    requestId: uuid("request_id").notNull(),
    trackingNumber: text("tracking_number"),
    trackingUrl: text("tracking_url"),
    trackingCompany: text("tracking_company"),
    labelUrl: text("label_url"),
    labelCreatedAt: ts("label_created_at"),
    labelUpdatedAt: ts("label_updated_at"),
    createdAt: ts("created_at").notNull().default(sql`statement_timestamp()`),
    updatedAt: ts("updated_at").notNull().default(sql`statement_timestamp()`),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.requestId),
    index("cm__reverse_deliveries_return_ix").on(t.orgId, t.returnId, t.createdAt, t.id),
    foreignKey({ columns: [t.orgId, t.returnId], foreignColumns: [returns.orgId, returns.id] }),
    foreignKey({ columns: [t.orgId, t.reverseFulfillmentOrderId], foreignColumns: [returnLines.orgId, returnLines.id] }),
    foreignKey({ columns: [t.orgId, t.requestId], foreignColumns: [govRequests.orgId, govRequests.id] }),
  ],
);

export const reverseDeliveryLines = base.table(
  "cm__reverse_delivery_lines",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    deliveryId: uuid("delivery_id").notNull(),
    returnLineItemId: uuid("return_line_item_id").notNull(),
    unitOffset: integer("unit_offset").notNull(),
    position: integer("position").notNull(),
    quantity: integer("quantity").notNull(),
    createdAt: ts("created_at").notNull().default(sql`statement_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.id, t.returnLineItemId),
    unique().on(t.orgId, t.deliveryId, t.position),
    unique().on(t.orgId, t.deliveryId, t.returnLineItemId),
    foreignKey({ columns: [t.orgId, t.deliveryId], foreignColumns: [reverseDeliveries.orgId, reverseDeliveries.id] }),
    foreignKey({ columns: [t.orgId, t.returnLineItemId], foreignColumns: [returnLines.orgId, returnLines.id] }),
  ],
);

export const returnExchangeLines = base.table(
  "cm__return_exchange_lines",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    returnId: uuid("return_id").notNull(),
    orderId: uuid("order_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    productId: uuid("product_id").notNull(),
    productTitle: text("product_title").notNull(),
    variantTitle: text("variant_title").notNull(),
    sku: text("sku"),
    quantity: integer("quantity").notNull(),
    unitPriceMinor: bigint("unit_price_minor", { mode: "bigint" }).notNull(),
    discountMinor: bigint("discount_minor", { mode: "bigint" }).notNull().default(0n),
    discountDescription: text("discount_description"),
    currency: char("currency", { length: 3 }).notNull(),
    locationId: uuid("location_id"),
    stockReservedAt: ts("stock_reserved_at"),
    orderLineId: uuid("order_line_id"),
    fulfillmentOrderId: uuid("fulfillment_order_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.returnId], foreignColumns: [returns.orgId, returns.orderId, returns.id] }),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }),
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }),
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.orderLineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.fulfillmentOrderId], foreignColumns: [fulfillmentOrders.orgId, fulfillmentOrders.orderId, fulfillmentOrders.id] }),
  ],
);

export const returnSettlements = base.table(
  "cm__return_settlements",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerPaymentId: text("provider_payment_id"),
    providerSessionId: text("provider_session_id"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    returnId: uuid("return_id").notNull(),
    orderId: uuid("order_id").notNull(),
    direction: text("direction").$type<SettlementDirection>().notNull(),
    method: text("method").$type<SettlementMethod>().notNull(),
    status: text("status").$type<SettlementStatus>().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    stripePaymentIntentId: text("stripe_payment_intent_id"),
    stripeCheckoutSessionId: text("stripe_checkout_session_id"),
    paymentUrl: text("payment_url"),
    govRequestId: uuid("gov_request_id"),
    errorMessage: text("error_message"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_return_settlements_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.returnId], foreignColumns: [returns.orgId, returns.orderId, returns.id] }),
    uniqueIndex("cm__return_settlements_pi_ux").on(t.orgId, t.stripePaymentIntentId).where(sql`stripe_payment_intent_id IS NOT NULL`),
    uniqueIndex("cm__return_settlements_session_ux").on(t.orgId, t.stripeCheckoutSessionId).where(sql`stripe_checkout_session_id IS NOT NULL`),
    uniqueIndex("cm__return_settlements_gov_ux").on(t.orgId, t.govRequestId).where(sql`gov_request_id IS NOT NULL`),
    uniqueIndex("cm__return_settlements_provider_payment_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerPaymentId)
      .where(sql`provider_payment_id IS NOT NULL`),
    uniqueIndex("cm__return_settlements_provider_session_ux").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerSessionId)
      .where(sql`provider_session_id IS NOT NULL`),
    ...paymentRoute("cm_return_settlement", t),
  ],
);

export const giftCards = base.table(
  "cm__gift_cards",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    codeSha256: text("code_sha256").notNull(),
    applicationKey: uuid("application_key").notNull().default(sql`null`), // The BEFORE INSERT trigger supplies the card ID.
    lastCharacters: text("last_characters").notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    initialMinor: bigint("initial_minor", { mode: "bigint" }).notNull(),
    balanceMinor: bigint("balance_minor", { mode: "bigint" }).notNull(),
    status: text("status").$type<"active" | "disabled">().notNull().default("active"),
    note: text("note"),
    expiresAt: ts("expires_at"),
    disabledAt: ts("disabled_at"),
    /** The order whose hold disabled this card (db/0762): releasing that hold enables it again only when the order has no refund that has not failed;
     *  otherwise, and at a cancel, the column is cleared and the card stays disabled for good (src/giftcards/products.ts). */
    voidedForOrder: uuid("voided_for_order"),
    issuedBy: text("issued_by").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.codeSha256),
    uniqueIndex("cm__gift_cards_application_key").on(t.orgId, t.applicationKey),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

/** The gift card issued for one unit of a gift card product line when its order was paid (db/0032_gift_card_products.sql). */
export const orderGiftCards = base.table(
  "cm__order_gift_cards",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    orderLineId: uuid("order_line_id").notNull(),
    unitIndex: integer("unit_index").notNull(),
    giftCardId: uuid("gift_card_id").notNull(),
    code: text("code").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.orderLineId, t.unitIndex),
    unique().on(t.orgId, t.giftCardId),
    foreignKey({ columns: [t.orgId, t.orderId, t.orderLineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
    foreignKey({ columns: [t.orgId, t.giftCardId], foreignColumns: [giftCards.orgId, giftCards.id] }),
  ],
);

/** Append-only: every change of a gift card's balance, with the balance after it. */
export const giftCardLedger = base.table(
  "cm__gift_card_ledger",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    giftCardId: uuid("gift_card_id").notNull(),
    kind: text("kind").$type<"issue" | "redeem" | "pending" | "commit" | "release" | "refund">().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    balanceAfterMinor: bigint("balance_after_minor", { mode: "bigint" }).notNull(),
    refType: text("ref_type"),
    refId: text("ref_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.giftCardId], foreignColumns: [giftCards.orgId, giftCards.id] }),
    uniqueIndex("cm__gift_card_ledger_once").on(t.orgId, t.giftCardId, t.kind, t.refType, t.refId).where(sql`ref_id IS NOT NULL`),
    uniqueIndex("cm__gift_card_ledger_closed_once").on(t.orgId, t.giftCardId, t.refType, t.refId).where(sql`kind IN ('commit','release') AND ref_id IS NOT NULL`),
  ],
);

// ---- The Shopify importer (db/0015_import.sql) --------------------------------------------------

export const shopifyImportRecords = base.table(
  "cm__shopify_import_records",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    kind: text("kind").notNull(),
    sourceId: text("source_id").notNull(),
    recordId: uuid("record_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.kind, t.sourceId] })],
);

export const importRuns = base.table(
  "cm__import_runs",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    source: text("source").$type<"shopify">().notNull(),
    format: text("format").$type<"csv" | "bulk_jsonl" | "mixed">().notNull(),
    by: text("by").notNull(),
    counts: jsonb("counts").notNull().default(sql`'{}'`),
    report: jsonb("report").notNull().default(sql`'{}'`),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

export const importJobs = base.table(
  "cm__import_jobs",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    id: uuid("id").notNull(),
    mode: text("mode").$type<"shopify" | "files">().notNull(),
    dryRun: boolean("dry_run").notNull(),
    status: text("status").$type<"queued" | "running" | "completed" | "failed">().notNull().default("queued"),
    stage: text("stage").notNull().default("queued"),
    attempt: integer("attempt").notNull().default(0),
    completed: integer("completed").notNull().default(0),
    total: integer("total"),
    report: jsonb("report").$type<import("../importer/run.ts").Report>(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
  ],
);

export const redactedEmails = base.table(
  "cm__redacted_emails",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    emailSha256: text("email_sha256").notNull(),
    redactedAt: ts("redacted_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    primaryKey({ columns: [t.orgId, t.emailSha256] }),
  ],
);

/** db/0884: addresses that hard-bounced or complained, kept as a per-shop HMAC so the row outlives an erasure and holds no address. */
export const emailSuppressions = base.table(
  "cm__email_suppressions",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    emailHash: text("email_hash").notNull(),
    reason: text("reason").notNull(),
    provider: text("provider").notNull(),
    providerEventId: text("provider_event_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.emailHash] }),
    check("cm__email_suppressions_reason_check", sql`reason IN ('hard_bounce', 'complaint', 'manual')`),
  ],
);

// ---- Doors for apps and agents (db/0017_doors.sql) ----------------------------------------------

/** An app's subscription to one outbox topic. The signing secret is derived from a server key and the row's id, so none is stored. */
export type WebhookMetafield = { namespace: string; key: string };
export const webhookSubscriptions = base.table(
  "cm__webhook_subscriptions",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    topic: text("topic").notNull(),
    callbackUrl: text("callback_url").notNull(),
    format: text("format").$type<"JSON">().notNull().default("JSON"),
    includeFields: text("include_fields").array().notNull().default(sql`'{}'`),
    metafieldNamespaces: text("metafield_namespaces").array().notNull().default(sql`'{}'`),
    metafields: jsonb("metafield_identifiers").$type<WebhookMetafield[]>().notNull().default(sql`'[]'::jsonb`),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /** db/0025: since when every delivery has failed; null while the last one succeeded. */
    failingSince: ts("failing_since"),
    /** db/0481: the app installation that made the subscription; null for one a person or agent made. */
    installationId: uuid("installation_id"),
    /** db/0481: an uninstalled app's app/uninstalled subscription, ended once that delivery has ended. */
    retireAfterDelivery: boolean("retire_after_delivery").notNull().default(false),
    /** db/0482: Shopify's `filter` (search syntax over the payload) and `name` (sent as X-Shopify-Name). */
    filter: text("filter"),
    name: text("name"),
    /** db/0518: the key that made it may read customers' personal data. False: deliveries are sent with the personal fields emptied (governance/pii.ts redactWebhookPayload). */
    personalData: boolean("personal_data").notNull().default(true),
    /** db/0874: when true, prolonged delivery failure disables the subscription instead of deleting it so delivery history stays replayable. */
    preserveOnFailure: boolean("preserve_on_failure").notNull().default(false),
    /** db/0874: when the subscription was disabled after prolonged failure; null while active. */
    disabledAt: ts("disabled_at"),
    /** db/0875: wire format for webhook deliveries (`shopify` default or native `archway_v1`). */
    payloadFormat: text("payload_format").$type<"shopify" | "archway_v1">().notNull().default("shopify"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    check("cm__webhook_subscriptions_payload_format_ck", sql`payload_format IN ('shopify', 'archway_v1')`),
    // db/0482: an address is taken per owner: the shop's own subscriptions, and each app installation's.
    uniqueIndex("cm__webhook_subscriptions_shop_address_ux").on(t.orgId, t.topic, t.callbackUrl).where(sql`installation_id IS NULL`),
    uniqueIndex("cm__webhook_subscriptions_app_address_ux").on(t.orgId, t.installationId, t.topic, t.callbackUrl).where(sql`installation_id IS NOT NULL`),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.installationId], foreignColumns: [appInstallations.orgId, appInstallations.id] }),
  ],
);

/** db/0834 cm__webhook_deliveries_first_response_category_check: the bounded categories of a finished delivery try. */
export const RESPONSE_CATEGORIES = [
  "http_2xx", "http_3xx", "http_410", "http_429", "http_4xx", "http_5xx", "http_other", "timeout", "network_error", "render_failed", "prepare_failed",
] as const;
export type ResponseCategory = typeof RESPONSE_CATEGORIES[number];

/** One row per subscription and outbox row it matched, with the retry state. */
export const webhookDeliveries = base.table(
  "cm__webhook_deliveries",
  {
    orgId: uuid("org_id").notNull(),
    subscriptionId: uuid("subscription_id").notNull(),
    outboxId: uuid("outbox_id").notNull(),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
    deliveredAt: ts("delivered_at"),
    lastError: text("last_error"),
    createdAt: ts("created_at").notNull().defaultNow(),
    /** db/0482: the bytes of the first try (retries send them again), the receiver's last status, when the last try ended, and the filter's "no". */
    body: text("body"),
    responseCode: integer("response_code"),
    lastAttemptAt: ts("last_attempt_at"),
    suppressedAt: ts("suppressed_at"),
    /** db/0834: the category of the first finished try (written once; events/webhooks.ts `responseCategory`), and when a 2xx was seen after the HTTP call returned. */
    firstResponseCategory: text("first_response_category").$type<ResponseCategory>(),
    ackedAt: ts("acked_at"),
    /** db/0874: when the delivery exhausted MAX_ATTEMPTS (or its preserved subscription was disabled), making it queryable as a dead letter for bulk replay. */
    deadLetteredAt: ts("dead_lettered_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.subscriptionId, t.outboxId] }),
    index("cm__webhook_deliveries_org_tryable_ix").on(t.orgId, t.nextAttemptAt, t.createdAt, t.subscriptionId, t.outboxId)
      .where(sql`delivered_at IS NULL AND suppressed_at IS NULL AND attempts < 9`),
    index("cm__webhook_deliveries_dead_letter_ix").on(t.orgId, t.subscriptionId, t.deadLetteredAt)
      .where(sql`dead_lettered_at IS NOT NULL`),
    foreignKey({ columns: [t.orgId, t.subscriptionId], foreignColumns: [webhookSubscriptions.orgId, webhookSubscriptions.id] }).onDelete("cascade"),
  ],
);

// ---- Gift card guesses (db/0018_gift_card_tender.sql) ------------------------------------------

export const giftCardGuesses = base.table("cm__gift_card_guesses", {
  orgId: uuid("org_id").notNull().references(() => orgs.id),
  keyHash: text("key_hash").notNull(),
  windowStart: ts("window_start").notNull(),
  failures: integer("failures").notNull().default(0),
}, t => [primaryKey({ columns: [t.orgId, t.keyHash] })]);

// ---- Agent checkout (db/0704_agent_checkout.sql) -----------------------------------------------

export type AgentSource = "ucp" | "acp";

export const agentCheckouts = base.table(
  "cm__agent_checkouts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    cartId: uuid("cart_id").notNull(),
    protocol: text("protocol").$type<AgentSource>().notNull(),
    keySha256: text("key_sha256").notNull(),
    agentProfileUrl: text("agent_profile_url"),
    status: text("status").$type<"active" | "canceled">().notNull().default("active"),
    buyerFirstName: text("buyer_first_name"),
    buyerLastName: text("buyer_last_name"),
    buyerPhone: text("buyer_phone"),
    selectedShippingOptionId: text("selected_shipping_option_id"),
    fulfillmentDestinationId: text("fulfillment_destination_id"),
    consent: jsonb("consent").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    canceledSnapshot: jsonb("canceled_snapshot").$type<Record<string, unknown> | null>(),
    orderId: uuid("order_id"),
    /** What the agent was last shown for an open checkout (db/0705): completion charges only this total, in this currency, for these cart contents. */
    quotedTotalMinor: bigint("quoted_total_minor", { mode: "bigint" }),
    quotedCurrency: text("quoted_currency"),
    quotedCartFingerprint: text("quoted_cart_fingerprint"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.cartId], foreignColumns: [carts.orgId, carts.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
  ],
);

export const agentIdempotency = base.table(
  "cm__agent_idempotency",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    scope: text("scope").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestHash: text("request_hash").notNull(),
    status: text("status").$type<"in_flight" | "done">().notNull().default("in_flight"),
    httpStatus: integer("http_status"),
    responseBody: jsonb("response_body").$type<unknown>(),
    /** The agent checkout this answer is about (db/0705), so redacting its buyer can remove it. */
    checkoutId: uuid("checkout_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.scope, t.idempotencyKey] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const delegatedPaymentTokens = base.table(
  "cm__delegated_payment_tokens",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: text("id").notNull(),
    checkoutSessionId: text("checkout_session_id").notNull(),
    merchantId: text("merchant_id").notNull(),
    maxAmountMinor: bigint("max_amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    outcome: text("outcome").$type<"succeed" | "decline">().notNull().default("succeed"),
    cardBrand: text("card_brand"),
    cardLast4: text("card_last4"),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    /** The payment attempt this token is reserved for (db/0705): the same attempt may use it again after a transient failure, no other may. */
    reservedAttemptId: uuid("reserved_attempt_id"),
    metadata: jsonb("metadata").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export type AgentPaymentStatus = "pending" | "unknown" | "succeeded" | "settled" | "declined" | "canceled" | "abandoned";
/** One durable payment attempt per direct checkout (db/0705). Its `providerKey` never changes. */
export const agentPaymentAttempts = base.table(
  "cm__agent_payment_attempts",
  {
    paymentProvider: text("payment_provider").$type<PaymentProviderId>(),
    providerAccountId: uuid("provider_account_id"),
    merchantAccountId: uuid("merchant_account_id"),
    providerChargeId: text("provider_charge_id"),
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    checkoutId: uuid("checkout_id").notNull(),
    providerKey: text("provider_key").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    status: text("status").$type<AgentPaymentStatus>().notNull().default("pending"),
    providerPaymentId: text("provider_payment_id"),
    chargeId: text("charge_id"),
    settlementContext: jsonb("settlement_context").$type<Record<string, unknown> | null>(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_agent_payment_attempts_complete_w2", sql`(payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique("cm__agent_payment_attempts_checkout_uq").on(t.orgId, t.checkoutId),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }),
    ...paymentRoute("cm_agent_payment_attempt", t),
  ],
);

// Per-shop configuration and the verified names that route public requests (0140).
export const shopDomains = base.table("cm__domains", {
  host: text("host").notNull(),
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  verified: boolean("verified").notNull().default(false),
  /** db/0885: the TXT value (`archway-verify=<32 hex>`) an owner-connected domain must publish at `_archway-verify.<host>`. Null on a platform-bound row. */
  verificationToken: text("verification_token"),
  verifiedAt: ts("verified_at"),
  dnsCheckedAt: ts("dns_checked_at"),
}, t => [primaryKey({ columns: [t.host] })]);

export const shopSettingsRows = base.table("cm__shop_settings", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  settings: jsonb("settings").$type<Record<string, string>>().notNull().default({}),
}, t => [primaryKey({ columns: [t.orgId] })]);

/** db/0490_settings_set1.sql: what a merchant chose about the checkout form and order processing. No row: the column defaults. */
export const checkoutSettings = base.table("cm__checkout_settings", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  shippingPhone: text("shipping_phone").$type<"DONT_INCLUDE" | "OPTIONAL" | "REQUIRED">().notNull().default("DONT_INCLUDE"),
  autoFulfill: text("auto_fulfill").$type<"NONE" | "GIFT_CARDS" | "ALL">().notNull().default("NONE"),
  autoArchive: boolean("auto_archive").notNull().default(false),
  contactMethod: text("contact_method").$type<"EMAIL" | "PHONE_OR_EMAIL">().notNull().default("EMAIL"),
  fullNameRequirement: text("full_name_requirement").$type<"FIRST_AND_LAST" | "LAST_ONLY">().notNull().default("FIRST_AND_LAST"),
  companyField: text("company_field").$type<"DONT_INCLUDE" | "OPTIONAL" | "REQUIRED">().notNull().default("DONT_INCLUDE"),
  addressLine2Field: text("address_line2_field").$type<"DONT_INCLUDE" | "OPTIONAL" | "REQUIRED">().notNull().default("OPTIONAL"),
  emailMarketingPreselectCountries: text("email_marketing_preselect_countries").array().notNull().default(sql`'{}'::text[]`),
  emailMarketingLabel: text("email_marketing_label").notNull().default("Email me with news and offers"),
  smsMarketingMode: text("sms_marketing_mode").$type<"DONT_SHOW" | "CHECKOUT_ONLY">().notNull().default("DONT_SHOW"),
  smsMarketingLabel: text("sms_marketing_label").notNull().default("Text me with news and offers"),
  tippingEnabled: boolean("tipping_enabled").notNull().default(false),
  orderActions: jsonb("order_actions").$type<{ buyAgain: boolean; return: boolean; cancel: boolean }>().notNull().default({ buyAgain: false, return: false, cancel: false }),
  addToCartLimitEnabled: boolean("add_to_cart_limit_enabled").notNull().default(true),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  /** db/0785: the checkout theme's tokens (src/checkout/theme.ts), parsed again on every read; NULL is the default look. */
  theme: jsonb("theme"),
  /** db/0785: the theme's own version, so a theme save does not make the checkout settings form stale. */
  themeVersion: integer("theme_version").notNull().default(0),
}, t => [primaryKey({ columns: [t.orgId] })]);

/** db/0792: the governed, versioned block list for all five checkout slots. */
export const checkoutBlocks = base.table("cm__checkout_blocks", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  blocks: jsonb("blocks").notNull().default(sql`'[]'`),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.orgId] })]);

/** db/0490_settings_set1.sql: Shopify's Shop.customerAccounts. No row: OPTIONAL. */
export const customerAccountSettings = base.table("cm__customer_account_settings", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  accounts: text("accounts").$type<"DISABLED" | "OPTIONAL" | "REQUIRED">().notNull().default("OPTIONAL"),
  version: integer("version").notNull().default(1),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.orgId] })]);

export const shopSecrets = base.table("cm__shop_secrets", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  name: text("name").notNull(),
  keyId: text("key_id").notNull(),
  ciphertext: text("ciphertext").notNull(),
}, t => [primaryKey({ columns: [t.orgId, t.name] })]);

export const shopSecretProposals = base.table("cm__shop_secret_proposals", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  ref: text("ref").notNull(),
  name: text("name").notNull(),
  keyId: text("key_id").notNull(),
  ciphertext: text("ciphertext").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.orgId, t.ref] })]);

/** db/0849: the shop a Console (organization, store) pair signs in to. Revoked, never deleted; at most one active binding per shop. */
export const consoleBindings = base.table("cm__console_bindings", {
  consoleOrgId: text("console_org_id").notNull(),
  consoleStoreId: text("console_store_id").notNull(),
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  createdAt: ts("created_at").notNull().default(sql`clock_timestamp()`),
  updatedAt: ts("updated_at").notNull().default(sql`clock_timestamp()`),
  revokedAt: ts("revoked_at"),
}, t => [
  primaryKey({ columns: [t.consoleOrgId, t.consoleStoreId] }),
  uniqueIndex("cm__console_bindings_active_org_uq").on(t.orgId).where(sql`revoked_at is null`),
]);

/** db/0850: a shop's data encryption keys, each wrapped under the deployment key. Destroyed keys stay as tombstones with an empty `wrappedDek`. */
export const shopKeys = base.table("cm__shop_keys", {
  orgId: uuid("org_id").notNull().references(() => shops.orgId),
  keyId: text("key_id").notNull(),
  kekId: text("kek_id").notNull(),
  wrappedDek: text("wrapped_dek").notNull(),
  active: boolean("active").notNull().default(true),
  createdAt: ts("created_at").notNull().default(sql`clock_timestamp()`),
  destroyedAt: ts("destroyed_at"),
}, t => [
  primaryKey({ columns: [t.orgId, t.keyId] }),
  uniqueIndex("cm__shop_keys_active_org_uq").on(t.orgId).where(sql`active and destroyed_at is null`),
]);

/** db/0284: one named preference of one staff principal (saved views). The value is JSON the admin owns. */
export const staffPreferences = base.table(
  "cm__staff_preferences",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    principalId: uuid("principal_id").notNull(),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    version: integer("version").notNull().default(1),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.principalId, t.key] })],
);

/** One row per signed-out Admin session (db/0760): the engine refuses that session id until `expiresAt`, when the cookie would have expired anyway. */
export const adminSessionRevocations = base.table(
  "cm__admin_session_revocations",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    sessionId: text("session_id").notNull(),
    principalId: text("principal_id").notNull(),
    actorId: text("actor_id").notNull(),
    revokedAt: ts("revoked_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.sessionId] }),
    index("cm__admin_session_revocations_expires_ix").on(t.orgId, t.expiresAt),
    index("cm__admin_session_revocations_actor_ix").on(t.orgId, t.actorId, t.expiresAt),
  ],
);

/** db/0790: the shop owner's custom pixels and its one Google Tag Manager pixel (src/pixels/custom.ts, src/pixels/store.ts). */
export const customPixels = base.table(
  "cm__custom_pixels",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<"custom" | "gtm">().notNull().default("custom"),
    status: text("status").$type<"connected" | "disconnected">().notNull().default("disconnected"),
    code: text("code"),
    gtm: jsonb("gtm"),
    privacy: jsonb("privacy").notNull().default(sql`'{}'::jsonb`),
    allowedDomains: text("allowed_domains").array().notNull().default(sql`'{}'`),
    cookieNames: text("cookie_names").array().notNull().default(sql`'{}'`),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    webPixelId: uuid("web_pixel_id"),
    webPixelSettings: jsonb("web_pixel_settings"),
    /** db/0900: the app that installed this custom pixel (null: merchant-owned). */
    appId: uuid("app_id"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    // The real index is on (org_id, lower(name)); a model cannot spell the expression, so only the plain column is given (what the drift test compares).
    uniqueIndex("cm__custom_pixels_name_ux").on(t.orgId),
    uniqueIndex("cm__custom_pixels_gtm_ux").on(t.orgId).where(sql`kind = 'gtm'`),
    foreignKey({ name: "cm__custom_pixels_app_fk", columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }).onDelete("set null"),
    index("cm__custom_pixels_org_app_idx").on(t.orgId, t.appId).where(sql`app_id is not null`),
  ],
);

/** db/0830: Shopify's FulfillmentService. One service per dedicated fulfilment location, which Commerce made with it. */
export const fulfillmentServices = base.table(
  "cm__fulfillment_services",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    locationId: uuid("location_id").notNull(),
    name: text("name").notNull(),
    handle: text("handle").notNull(),
    callbackUrl: text("callback_url"),
    /** The app that registered the service (null: the shop's own, registered by a person or an agent key). Only that app accepts or rejects its requests. */
    appId: uuid("app_id"),
    trackingSupport: boolean("tracking_support").notNull().default(true),
    inventoryManagement: boolean("inventory_management").notNull().default(false),
    fulfillmentOrdersOptIn: boolean("fulfillment_orders_opt_in").notNull().default(true),
    active: boolean("active").notNull().default(true),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.handle),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.locationId),
    foreignKey({ columns: [t.orgId, t.locationId], foreignColumns: [locations.orgId, locations.id] }),
    foreignKey({ name: "cm__fulfillment_services_app_fk", columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }).onDelete("set null"),
    index("cm__fulfillment_services_org_app_idx").on(t.orgId, t.appId).where(sql`app_id is not null`),
  ],
);

/** db/0833: a shipping label bought through the shop's label provider (src/fulfillment/labels.ts holds the state machine). */
export type ShippingLabelDirection = "outbound" | "return";
export type ShippingLabelStatus = "pending" | "purchased" | "purchased_unreadable" | "voided" | "failed";
export const shippingLabels = base.table(
  "cm__shipping_labels",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    fulfillmentId: uuid("fulfillment_id"),
    returnId: uuid("return_id"),
    direction: text("direction").$type<ShippingLabelDirection>().notNull(),
    /** The provider's idempotency key: `out:<fulfillmentId|orderId>:<n>` or `ret:<returnId>:<n>`. */
    reference: text("reference").notNull(),
    provider: text("provider").notNull(),
    providerLabelId: text("provider_label_id"),
    providerShipmentId: text("provider_shipment_id"),
    providerRateId: text("provider_rate_id"),
    status: text("status").$type<ShippingLabelStatus>().notNull().default("pending"),
    format: text("format").$type<"pdf" | "zpl" | "png">().notNull().default("pdf"),
    carrierCode: text("carrier_code"),
    serviceCode: text("service_code"),
    serviceName: text("service_name"),
    trackingCompany: text("tracking_company"),
    trackingNumber: text("tracking_number"),
    trackingUrl: text("tracking_url"),
    labelUrl: text("label_url"),
    costMinor: bigint("cost_minor", { mode: "bigint" }),
    currency: char("currency", { length: 3 }),
    lastError: text("last_error"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    voidedAt: ts("voided_at"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.reference),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.fulfillmentId], foreignColumns: [fulfillments.orgId, fulfillments.id] }),
    foreignKey({ columns: [t.orgId, t.returnId], foreignColumns: [returns.orgId, returns.id] }),
    index("cm__shipping_labels_order_idx").on(t.orgId, t.orderId, t.createdAt.desc()),
    index("cm__shipping_labels_fulfillment_idx").on(t.orgId, t.fulfillmentId).where(sql`fulfillment_id IS NOT NULL`),
    index("cm__shipping_labels_return_idx").on(t.orgId, t.returnId).where(sql`return_id IS NOT NULL`),
    // One live label per target (the return, else the fulfilment, else the order): the expression is part of the key, as in db/0833.
    uniqueIndex("cm__shipping_labels_one_active").on(t.orgId, t.direction, sql`coalesce(return_id, fulfillment_id, order_id)`).where(sql`status IN ('pending', 'purchased', 'purchased_unreadable')`),
  ],
);

/** db/0870: the managed label account opened for a shop, one open row per mode. It holds no key: those are sealed in cm__shop_secrets. */
export type ShippingBillingMode = "merchant_wallet" | "platform_consolidated";
export const shippingAccounts = base.table(
  "cm__shipping_accounts",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    orgId: uuid("org_id").notNull(),
    provider: text("provider").$type<"easypost_managed">().notNull(),
    externalAccountId: text("external_account_id").notNull(),
    mode: text("mode").$type<"test" | "live">().notNull(),
    billingMode: text("billing_mode").$type<ShippingBillingMode>().notNull().default("merchant_wallet"),
    markupBps: integer("markup_bps").notNull().default(0),
    status: text("status").$type<"active" | "suspended" | "disconnected">().notNull().default("active"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    disconnectedAt: ts("disconnected_at"),
    /** db/0885: when a tokenized wallet method was last attached, and its priority. The Stripe references are never stored. */
    walletFundedAt: ts("wallet_funded_at"),
    walletMethodPriority: text("wallet_method_priority").$type<"primary" | "secondary">(),
  },
  (t) => [
    unique().on(t.orgId, t.id),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    check("cm__shipping_accounts_wallet_method_priority_check", sql`wallet_method_priority IN ('primary', 'secondary')`),
    uniqueIndex("cm__shipping_accounts_one_open").on(t.orgId, t.provider, t.mode).where(sql`status <> 'disconnected'`),
    uniqueIndex("cm__shipping_accounts_external_open").on(t.provider, t.mode, t.externalAccountId).where(sql`status <> 'disconnected'`),
  ],
);

/** db/0870: what each label cost and what was billed for it. Append-only: a void is a second row with the purchase's amounts negated. */
export const shippingLabelLedger = base.table(
  "cm__shipping_label_ledger",
  {
    id: uuid("id").primaryKey().default(sql`uuidv7()`),
    orgId: uuid("org_id").notNull(),
    shippingLabelId: uuid("shipping_label_id").notNull(),
    shippingAccountId: uuid("shipping_account_id"),
    entryType: text("entry_type").$type<"purchase" | "void_refund" | "carrier_adjustment">().notNull(),
    currency: text("currency").notNull(),
    carrierCostMinor: bigint("carrier_cost_minor", { mode: "bigint" }).notNull(),
    platformFeeMinor: bigint("platform_fee_minor", { mode: "bigint" }).notNull().default(sql`0`),
    billedMinor: bigint("billed_minor", { mode: "bigint" }).notNull(),
    billingMode: text("billing_mode").$type<"byok" | ShippingBillingMode>().notNull(),
    providerReference: text("provider_reference"),
    /** db/0896, on a carrier_adjustment: why the carrier adjusted the postage, and the weights it reweighed from and to. */
    adjustmentReason: text("adjustment_reason"),
    declaredWeightGrams: integer("declared_weight_grams"),
    actualWeightGrams: integer("actual_weight_grams"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.shippingLabelId], foreignColumns: [shippingLabels.orgId, shippingLabels.id] }),
    foreignKey({ columns: [t.orgId, t.shippingAccountId], foreignColumns: [shippingAccounts.orgId, shippingAccounts.id] }),
    index("cm__shipping_label_ledger_created_idx").on(t.orgId, t.createdAt.desc()),
    uniqueIndex("cm__shipping_label_ledger_once").on(t.orgId, t.shippingLabelId, t.entryType).where(sql`entry_type IN ('purchase', 'void_refund')`),
    uniqueIndex("cm__shipping_label_ledger_adjustment_ux").on(t.orgId, t.shippingLabelId, t.providerReference)
      .where(sql`entry_type = 'carrier_adjustment' AND provider_reference IS NOT NULL`),
  ],
);

/** db/0813: a named checkout link, /buy/<slug>: fixed lines, an optional discount code, and a use count claimed on each GET (max_uses bounds it). */
export type CheckoutLinkLine = { variantLegacyId: string; quantity: number };
export const checkoutLinks = base.table(
  "cm__checkout_links",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    lines: jsonb("lines").$type<CheckoutLinkLine[]>().notNull(),
    discountCode: text("discount_code"),
    note: text("note"),
    attributes: jsonb("attributes").$type<{ key: string; value: string }[]>().notNull().default(sql`'[]'::jsonb`),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    enabled: boolean("enabled").notNull().default(true),
    maxUses: integer("max_uses"),
    usesCount: integer("uses_count").notNull().default(0),
    expiresAt: ts("expires_at"),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.slug),
    index("cm__checkout_links_org_created_idx").on(t.orgId, t.createdAt.desc(), t.id.desc()),
  ],
);

/** db/0891: a synonym group: a search for any one of its terms also finds the products that match the others. */
export const searchSynonyms = base.table(
  "cm__search_synonyms",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    terms: text("terms").array().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
);

/** db/0891: the products pinned, in order, to the top of the relevance-sorted results of one normalized query. */
export const searchBoosts = base.table(
  "cm__search_boosts",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    queryNormalized: text("query_normalized").notNull(),
    productIds: uuid("product_ids").array().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] }), unique().on(t.orgId, t.queryNormalized)],
);

export const contentPreviews = base.table("cm__content_previews", {
  orgId: uuid("org_id").notNull(),
  tokenSha256: text("token_sha256").notNull(),
  pageId: uuid("page_id"),
  articleId: uuid("article_id"),
  blogId: uuid("blog_id"),
  sectionId: uuid("section_id"),
  expiresAt: ts("expires_at").notNull(),
}, (t) => [
  foreignKey({ columns: [t.orgId, t.blogId], foreignColumns: [blogs.orgId, blogs.id] }).onDelete("cascade"),
  foreignKey({ columns: [t.orgId, t.sectionId], foreignColumns: [metaobjects.orgId, metaobjects.id] }).onDelete("cascade"),
  primaryKey({ columns: [t.orgId, t.tokenSha256] }),
  foreignKey({ columns: [t.orgId, t.pageId], foreignColumns: [pages.orgId, pages.id] }).onDelete("cascade"),
  foreignKey({ columns: [t.orgId, t.articleId], foreignColumns: [articles.orgId, articles.id] }).onDelete("cascade"),
]);
// ---- Shopify-compatible Wasm functions and run logs (db/0706_functions.sql, db/0886_functions_expanded_targets.sql) ----------

export type FunctionApiType = "discounts" | "delivery_customization" | "payment_customization" | "cart_transform" | "validation";
export type FunctionTarget =
  | "cart.delivery-options.transform.run"
  | "cart.validations.generate.run"
  | "cart.payment-methods.transform.run"
  | "cart.transform.run"
  | "cart.lines.discounts.generate.run"
  | "cart.delivery-options.discounts.generate.run"
  | "purchase.delivery-customization.run"
  | "purchase.payment-customization.run";
export type FunctionDiscountClass = "PRODUCT" | "ORDER" | "SHIPPING";

export const shopFunctions = base.table(
  "cm__functions",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    handle: text("handle").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    ui: jsonb("ui").$type<FunctionUi>().notNull().default({ enableCreate: true, paths: { create: "/", details: "/" } }),
    apiType: text("api_type").$type<FunctionApiType>().notNull(),
    apiVersion: text("api_version").notNull(),
    target: text("target").$type<FunctionTarget>().notNull(),
    exportName: text("export_name").notNull().default("_start"),
    inputQuery: text("input_query").notNull(),
    wasmBytes: bytea("wasm_bytes").notNull(),
    wasmSha256: text("wasm_sha256").notNull(),
    wasmSizeBytes: integer("wasm_size_bytes").notNull(),
    discountClasses: text("discount_classes").array().$type<FunctionDiscountClass[]>().notNull().default(sql`'{PRODUCT}'`),
    combinesWithProduct: boolean("combines_with_product").notNull().default(false),
    combinesWithOrder: boolean("combines_with_order").notNull().default(false),
    combinesWithShipping: boolean("combines_with_shipping").notNull().default(false),
    configuration: jsonb("configuration").$type<unknown | null>(),
    enabled: boolean("enabled").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    version: integer("version").notNull().default(1),
    /** Shopify's schedule: an enabled function runs only when `starts_at <= now < ends_at`; null is open-ended. */
    startsAt: ts("starts_at"),
    endsAt: ts("ends_at"),
    /** db/0900: the app that installed this Wasm function (null: merchant-owned). */
    appId: uuid("app_id"),
    /** Explicit deployments use their own installation and activation records. */
    deliveryInstallationId: uuid("delivery_installation_id"),
    paymentInstallationId: uuid("payment_installation_id"),
    validationInstallationId: uuid("validation_installation_id"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__functions_shop_handle_ux").on(t.orgId, t.handle).where(sql`target <> 'cart.transform.run' and payment_installation_id is null and validation_installation_id is null and delivery_installation_id is null`),
    uniqueIndex("cm__functions_delivery_owner_ux").on(t.orgId, t.appId, t.deliveryInstallationId, t.id),
    foreignKey({ name: "cm__functions_delivery_installation_fk", columns: [t.orgId, t.appId, t.deliveryInstallationId], foreignColumns: [appInstallations.orgId, appInstallations.appId, appInstallations.id] }).onDelete("cascade"),
    uniqueIndex("cm__functions_payment_owner_ux").on(t.orgId, t.appId, t.paymentInstallationId, t.id),
    foreignKey({ name: "cm__functions_payment_installation_fk", columns: [t.orgId, t.appId, t.paymentInstallationId], foreignColumns: [appInstallations.orgId, appInstallations.appId, appInstallations.id] }).onDelete("cascade"),
    uniqueIndex("cm__functions_validation_owner_ux").on(t.orgId, t.appId, t.validationInstallationId, t.id),
    foreignKey({ name: "cm__functions_validation_installation_fk", columns: [t.orgId, t.appId, t.validationInstallationId], foreignColumns: [appInstallations.orgId, appInstallations.appId, appInstallations.id] }).onDelete("cascade"),
    uniqueIndex("cm__functions_app_handle_ux").on(t.orgId, t.appId, t.handle).where(sql`app_id is not null`),
    uniqueIndex("cm__functions_owner_ux").on(t.orgId, t.appId, t.id),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ name: "cm__functions_app_fk", columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }).onDelete("set null"),
    index("cm__functions_org_app_idx").on(t.orgId, t.appId).where(sql`app_id is not null`),
  ],
);

export const functionRuns = base.table(
  "cm__function_runs",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    functionId: uuid("function_id").notNull(),
    deliveryCustomizationId: uuid("delivery_customization_id"),
    paymentCustomizationId: uuid("payment_customization_id"),
    validationId: uuid("validation_id"),
    target: text("target").notNull(),
    status: text("status").$type<"success" | "failure">().notNull(),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    fuelUsed: bigint("fuel_used", { mode: "bigint" }).notNull().default(0n),
    fuelLimit: bigint("fuel_limit", { mode: "bigint" }).notNull(),
    memoryBytes: bigint("memory_bytes", { mode: "bigint" }).notNull().default(0n),
    durationMs: integer("duration_ms").notNull().default(0),
    inputJson: jsonb("input_json").$type<unknown | null>(),
    outputJson: jsonb("output_json").$type<unknown | null>(),
    logs: text("logs").notNull().default(""),
    cartId: uuid("cart_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ name: "cm__function_runs_delivery_customization_fk", columns: [t.orgId, t.functionId, t.deliveryCustomizationId],
      foreignColumns: [deliveryCustomizations.orgId, deliveryCustomizations.functionId, deliveryCustomizations.id] }).onDelete("cascade"),
    index("cm__delivery_error_history_ix").on(t.orgId, t.deliveryCustomizationId, t.createdAt.desc(), t.id.desc()).where(sql`delivery_customization_id is not null and status = 'failure'`),
    foreignKey({ name: "cm__function_runs_payment_customization_fk", columns: [t.orgId, t.functionId, t.paymentCustomizationId],
      foreignColumns: [paymentCustomizations.orgId, paymentCustomizations.functionId, paymentCustomizations.id] }).onDelete("cascade"),
    index("cm__payment_error_history_ix").on(t.orgId, t.paymentCustomizationId, t.createdAt.desc(), t.id.desc()).where(sql`payment_customization_id is not null and status = 'failure'`),
    foreignKey({ name: "cm__function_runs_validation_fk", columns: [t.orgId, t.functionId, t.validationId],
      foreignColumns: [cartValidations.orgId, cartValidations.functionId, cartValidations.id] }).onDelete("cascade"),
    index("cm__validation_error_history_ix").on(t.orgId, t.validationId, t.createdAt.desc(), t.id.desc()).where(sql`validation_id is not null and status = 'failure'`),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    foreignKey({ columns: [t.orgId, t.functionId], foreignColumns: [shopFunctions.orgId, shopFunctions.id] }).onDelete("cascade"),
  ],
);

// ---- Notification templates (db/0708_notification_templates.sql) -------------------------------

/** Per-shop merchant overrides and enabled flags for Shopify-shaped notifications. */
export const notificationTemplates = base.table(
  "cm__notification_templates",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId, { onDelete: "cascade" }),
    handle: text("handle").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    subject: text("subject"),
    body: text("body"),
    // Structured copy (0786, src/notifications/copy.ts): plain text the default body shows in place of its own wording; NULL is the default.
    heading: text("heading"),
    introText: text("intro_text"),
    ctaLabel: text("cta_label"),
    footerText: text("footer_text"),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.handle] })],
);

/** Append-only version history of every notification template edit and revert. */
export const notificationTemplateVersions = base.table(
  "cm__notification_template_versions",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId, { onDelete: "cascade" }),
    id: uuid("id").notNull(),
    handle: text("handle").notNull(),
    version: integer("version").notNull(),
    action: text("action").$type<"update" | "revert">().notNull(),
    enabled: boolean("enabled").notNull(),
    subject: text("subject"),
    body: text("body"),
    heading: text("heading"),
    introText: text("intro_text"),
    ctaLabel: text("cta_label"),
    footerText: text("footer_text"),
    changedBy: text("changed_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.handle, t.version),
  ],
);

/** Durable ops notices recorded when a broken merchant override falls back to the default template during delivery. */
export const notificationOpsNotices = base.table(
  "cm__notification_ops_notices",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId, { onDelete: "cascade" }),
    id: uuid("id").notNull(),
    handle: text("handle").notNull(),
    outboxId: uuid("outbox_id"),
    errorMessage: text("error_message").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
);

/** db/0716: one Stripe payout of the shop's own account, as last read from Stripe or its webhook (src/finance/sync.ts). */
export const payouts = base.table(
  "cm__payouts",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    stripePayoutId: text("stripe_payout_id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).generatedAlwaysAsIdentity(),
    status: text("status").$type<"pending" | "in_transit" | "paid" | "failed" | "canceled">().notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    arrivalDate: ts("arrival_date").notNull(),
    stripeCreatedAt: ts("stripe_created_at").notNull(),
    automatic: boolean("automatic").notNull(),
    livemode: boolean("livemode").notNull(),
    transactionsSyncedAt: ts("transactions_synced_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.stripePayoutId] }), unique().on(t.orgId, t.legacyId)],
);

/** db/0716: one Stripe balance transaction of the shop's own account, with the payout it was paid out in and the order it belongs to once known. */
export const balanceTransactions = base.table(
  "cm__balance_transactions",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    stripeBalanceTransactionId: text("stripe_balance_transaction_id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).generatedAlwaysAsIdentity(),
    type: text("type").notNull(),
    stripeType: text("stripe_type").notNull(),
    reportingCategory: text("reporting_category").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    feeMinor: bigint("fee_minor", { mode: "bigint" }).notNull(),
    netMinor: bigint("net_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    status: text("status").$type<"available" | "pending">().notNull(),
    stripeCreatedAt: ts("stripe_created_at").notNull(),
    availableOn: ts("available_on").notNull(),
    sourceId: text("source_id"),
    sourceKind: text("source_kind"),
    chargeId: text("charge_id"),
    paymentIntentId: text("payment_intent_id"),
    refundId: text("refund_id"),
    disputeId: text("dispute_id"),
    stripePayoutId: text("stripe_payout_id"),
    orderId: uuid("order_id"),
    livemode: boolean("livemode").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.stripeBalanceTransactionId] }),
    unique().on(t.orgId, t.legacyId),
    foreignKey({ columns: [t.orgId, t.stripePayoutId], foreignColumns: [payouts.orgId, payouts.stripePayoutId] }),
  ],
);

/** db/0716: the shop's Stripe balance at the last good finance sync, when that was, the last failure, and the one-sync-at-a-time lease. */
export const financeState = base.table("cm__finance_state", {
  orgId: uuid("org_id").primaryKey().references(() => orgs.id),
  available: jsonb("available").notNull().default([]),
  pending: jsonb("pending").notNull().default([]),
  syncedAt: ts("synced_at"),
  attemptedAt: ts("attempted_at"),
  lastError: text("last_error"),
  syncLeaseUntil: ts("sync_lease_until"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});
// ---- Apps (db/0481_apps.sql) ----------------------------------------------------------------------------------------

/** db/0846 (GR-19): the platform's catalogue of first-party apps, installed on many shops. No org_id: it is no tenant table, and holds no secret. */
export const platformApps = base.table("cm__platform_apps", {
  id: uuid("id").primaryKey(),
  handle: text("handle").notNull().unique(),
  title: text("title").notNull(),
  clientId: text("client_id").notNull().unique(),
  secretVersion: integer("secret_version").notNull().default(1),
  requestedScopes: text("requested_scopes").array().notNull().default(sql`'{}'`),
  redirectUrls: text("redirect_urls").array().notNull().default(sql`'{}'`),
  appUrl: text("app_url"),
  developerName: text("developer_name"),
  complianceUrls: jsonb("compliance_urls").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
  disabledAt: ts("disabled_at"),
  version: integer("version").notNull().default(1),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const apps = base.table(
  "cm__apps",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    kind: text("kind").$type<"custom" | "oauth">().notNull(),
    title: text("title").notNull(),
    handle: text("handle").notNull(),
    clientId: text("client_id").notNull().unique(),
    secretVersion: integer("secret_version").notNull().default(1),
    requestedScopes: text("requested_scopes").array().notNull().default(sql`'{}'`),
    redirectUrls: text("redirect_urls").array().notNull().default(sql`'{}'`),
    appUrl: text("app_url"),
    developerName: text("developer_name"),
    createdBy: text("created_by").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    /** db/0482: where the mandatory compliance webhooks go, by topic ({"customers/data_request": url, "customers/redact": url, "shop/redact": url}). */
    complianceUrls: jsonb("compliance_urls").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    /** db/0846 (GR-19): the platform app this shop's row installs; null for an app the shop made itself. */
    platformAppId: uuid("platform_app_id").references(() => platformApps.id),
    /** db/0900: GitHub/URL source tracking for `archway.app.v1` installed apps. */
    sourceKind: text("source_kind").$type<"github" | "url">(),
    sourceSpec: text("source_spec"),
    sourceRepo: text("source_repo"),
    sourceRef: text("source_ref"),
    sourcePinnedSha: text("source_pinned_sha"),
    sourceManifestSha256: text("source_manifest_sha256"),
    sourceVersion: text("source_version"),
    sourceManifest: jsonb("source_manifest").$type<Record<string, unknown>>(),
    sourceSyncedAt: ts("source_synced_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    unique().on(t.orgId, t.handle),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    uniqueIndex("cm__apps_org_platform_app_ux").on(t.orgId, t.platformAppId).where(sql`platform_app_id is not null`),
    index("cm__apps_org_source_kind_idx").on(t.orgId, t.sourceKind).where(sql`source_kind is not null`),
  ],
);

export const appInstallations = base.table(
  "cm__app_installations",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull(),
    appId: uuid("app_id").notNull(),
    grantedScopes: text("granted_scopes").array().notNull().default(sql`'{}'`),
    installedBy: text("installed_by").notNull(),
    installedByKey: uuid("installed_by_key"),
    installedAt: ts("installed_at").notNull().defaultNow(),
    uninstalledAt: ts("uninstalled_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    uniqueIndex("cm__app_installations_owner_ux").on(t.orgId, t.appId, t.id),
    uniqueIndex("cm__app_installations_live_ux").on(t.orgId, t.appId).where(sql`uninstalled_at IS NULL`),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }),
  ],
);

export type TransformMetafield = {
  legacyId?: string; namespace: string; key: string; type: string; value: string;
  /** ISO timestamps on mutable registrations, absent on older records and immutable cart transforms. */
  createdAt?: string; updatedAt?: string;
};

export const cartTransforms = base.table(
  "cm__cart_transforms",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    appId: uuid("app_id").notNull(),
    installationId: uuid("installation_id").notNull(),
    functionId: uuid("function_id").notNull(),
    blockOnFailure: boolean("block_on_failure").notNull().default(false),
    metafields: jsonb("metafields").$type<TransformMetafield[]>().notNull().default([]),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.installationId),
    unique().on(t.orgId, t.functionId),
    foreignKey({ columns: [t.orgId, t.appId, t.installationId], foreignColumns: [appInstallations.orgId, appInstallations.appId, appInstallations.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.appId, t.functionId], foreignColumns: [shopFunctions.orgId, shopFunctions.appId, shopFunctions.id] }).onDelete("cascade"),
  ],
);

export const deliveryCustomizations = base.table(
  "cm__delivery_customizations",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    appId: uuid("app_id").notNull(),
    installationId: uuid("installation_id").notNull(),
    functionId: uuid("function_id").notNull(),
    title: text("title").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    metafields: jsonb("metafields").$type<TransformMetafield[]>().notNull().default([]),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.functionId, t.id),
    index("cm__delivery_customizations_active_ix").on(t.orgId, t.createdAt, t.id).where(sql`enabled and deleted_at is null`),
    index("cm__delivery_customizations_owner_ix").on(t.orgId, t.installationId, t.createdAt, t.id).where(sql`deleted_at is null`),
    foreignKey({ columns: [t.orgId, t.appId, t.installationId, t.functionId],
      foreignColumns: [shopFunctions.orgId, shopFunctions.appId, shopFunctions.deliveryInstallationId, shopFunctions.id] }).onDelete("cascade"),
  ],
);

export const paymentCustomizations = base.table(
  "cm__payment_customizations",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    appId: uuid("app_id").notNull(),
    installationId: uuid("installation_id").notNull(),
    functionId: uuid("function_id").notNull(),
    title: text("title").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    metafields: jsonb("metafields").$type<TransformMetafield[]>().notNull().default([]),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.functionId, t.id),
    foreignKey({ columns: [t.orgId, t.appId, t.installationId, t.functionId],
      foreignColumns: [shopFunctions.orgId, shopFunctions.appId, shopFunctions.paymentInstallationId, shopFunctions.id] }).onDelete("cascade"),
  ],
);

export const cartValidations = base.table(
  "cm__cart_validations",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    appId: uuid("app_id").notNull(),
    installationId: uuid("installation_id").notNull(),
    functionId: uuid("function_id").notNull(),
    title: text("title").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    blockOnFailure: boolean("block_on_failure").notNull().default(false),
    metafields: jsonb("metafields").$type<TransformMetafield[]>().notNull().default([]),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
    deletedAt: ts("deleted_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index("cm__cart_validations_active_ix").on(t.orgId, t.createdAt, t.id).where(sql`enabled and deleted_at is null`),
    index("cm__cart_validations_owner_ix").on(t.orgId, t.installationId, t.createdAt, t.id).where(sql`deleted_at is null`),
    unique().on(t.orgId, t.functionId, t.id),
    foreignKey({ columns: [t.orgId, t.appId, t.installationId, t.functionId],
      foreignColumns: [shopFunctions.orgId, shopFunctions.appId, shopFunctions.validationInstallationId, shopFunctions.id] }).onDelete("cascade"),
  ],
);

export const appTokens = base.table(
  "cm__app_tokens",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    installationId: uuid("installation_id").notNull(),
    tokenSha256: text("token_sha256").notNull().unique(),
    refreshTokenSha256: text("refresh_token_sha256"),
    refreshExpiresAt: ts("refresh_expires_at"),
    kind: text("kind").$type<"offline" | "online">().notNull(),
    label: text("label"),
    userKeyId: uuid("user_key_id"),
    associatedUser: jsonb("associated_user"),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    uniqueIndex("cm__app_tokens_refresh_ux").on(t.orgId, t.installationId).where(sql`refresh_token_sha256 IS NOT NULL AND revoked_at IS NULL`),
    index("cm__app_tokens_installation_ix").on(t.orgId, t.installationId),
    foreignKey({ columns: [t.orgId, t.installationId], foreignColumns: [appInstallations.orgId, appInstallations.id] }),
  ],
);

export const appAuthCodes = base.table(
  "cm__app_auth_codes",
  {
    orgId: uuid("org_id").notNull(),
    codeSha256: text("code_sha256").notNull(),
    appId: uuid("app_id").notNull(),
    scopes: text("scopes").array().notNull(),
    redirectUri: text("redirect_uri").notNull(),
    perUser: boolean("per_user").notNull().default(false),
    userKeyId: uuid("user_key_id").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.codeSha256] }),
    foreignKey({ columns: [t.orgId, t.appId], foreignColumns: [apps.orgId, apps.id] }),
  ],
);

// ---- order money ledger (db/0723, LEDGER-DESIGN v3.2 sections 1 and 4). Step 1: the tables exist; nothing writes them yet. ----

/** One ledger entry. Append-only: a trigger refuses update, delete and truncate. src/money/ plans and appends them. */
export const orderMoneyEntries = base.table(
  "cm__order_money_entries",
  {
    orgId: uuid("org_id").notNull(),
    orderId: uuid("order_id").notNull(),
    seq: integer("seq").notNull(),
    id: uuid("id").notNull(),
    groupSeq: integer("group_seq").notNull(),
    groupKind: text("group_kind").$type<"placement" | "payment" | "edit" | "refund_plan" | "refund_booking" | "outside_refund" | "release"
      | "dispute" | "exchange" | "return" | "write_off" | "tax" | "debt">().notNull(),
    groupKey: text("group_key").notNull(),
    commandHash: bytea("command_hash").notNull(),
    kind: text("kind").$type<"sale" | "edit_change" | "units_refunded" | "return_credit" | "expected_return_credit" | "exchange_line" | "fee"
      | "concession" | "concession_return" | "debt" | "payment" | "refund" | "dispute_loss" | "reserve" | "unreserve" | "stripe_tax">().notNull(),
    book: text("book").$type<"value" | "cash" | "reservation" | "stripe_tax">().generatedAlwaysAs(sql`db/0723 (case on kind)`),
    positionDelta: bigint("position_delta", { mode: "bigint" }).generatedAlwaysAs(sql`db/0723 (case on kind, amount_minor)`),
    target: text("target").$type<"line" | "shipping" | "order">().notNull(),
    lineId: uuid("line_id"),
    quantity: integer("quantity"),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull().default(0n),
    includedTaxMinor: bigint("included_tax_minor", { mode: "bigint" }).notNull().default(0n),
    currency: char("currency", { length: 3 }).notNull(),
    shopAmountMinor: bigint("shop_amount_minor", { mode: "bigint" }),
    shopTaxMinor: bigint("shop_tax_minor", { mode: "bigint" }),
    shopRun: text("shop_run").generatedAlwaysAs(sql`db/0723 (case on kind, amount_minor, reverses_seq)`),
    tender: text("tender").$type<"stripe" | "braintree" | "adyen" | "gift_card" | "manual">(),
    tenderRef: text("tender_ref"),
    stripeRefundable: boolean("stripe_refundable"),
    destination: text("destination").$type<"same_tender" | "gift_card">(),
    destinationRef: text("destination_ref"),
    taxOwner: text("tax_owner").$type<"engine" | "stripe_kept">(),
    taxTxn: text("tax_txn"),
    taxRef: text("tax_ref"),
    sourceKind: text("source_kind").$type<"order" | "edit" | "refund" | "payment_txn" | "return" | "settlement" | "dispute" | "gov_request"
      | "tax_txn" | "tax_reversal">(),
    sourceId: text("source_id"),
    requestId: uuid("request_id"),
    baseRequestId: text("base_request_id"),
    returnId: uuid("return_id"),
    returnGeneration: integer("return_generation"),
    scopeSeq: integer("scope_seq"),
    reversesSeq: integer("reverses_seq"),
    ofSeq: integer("of_seq"),
    cause: text("cause").$type<"floor_line" | "floor_order" | "scope_release">(),
    concessionReason: text("concession_reason").$type<"goodwill" | "outside_refund" | "base_request" | "dispute" | "failed_leg" | "exchange_unreturned">(),
    replayKey: text("replay_key").notNull(),
    origin: text("origin").$type<"live" | "first_touch" | "backfill" | "import">().notNull().default("live"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.currency], foreignColumns: [orders.orgId, orders.id, orders.currency] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.lineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
    foreignKey({ columns: [t.orgId, t.requestId], foreignColumns: [govRequests.orgId, govRequests.id] }),
    uniqueIndex("cm_ome_seq").on(t.orgId, t.orderId, t.seq),
    uniqueIndex("cm_ome_replay").on(t.orgId, t.orderId, t.replayKey),
    uniqueIndex("cm_ome_reverses").on(t.orgId, t.orderId, t.reversesSeq).where(sql`reverses_seq is not null`),
    uniqueIndex("cm_ome_group_key").on(t.orgId, t.orderId, t.groupKey).where(sql`seq = group_seq`),
    check("cm_ome_tender_domain", sql`tender IS NULL OR tender IN ('stripe', 'gift_card', 'manual', 'braintree', 'adyen')`),
  ],
);

/** One row per accepted money command, with or without entries (1.4). Replay is decided on it before planning. Immutable. */
export const moneyCommands = base.table(
  "cm__money_commands",
  {
    orgId: uuid("org_id").notNull(),
    orderId: uuid("order_id").notNull(),
    groupKey: text("group_key").notNull(),
    commandHash: bytea("command_hash").notNull(),
    command: text("command").notNull(),
    firstSeq: integer("first_seq"),
    shopExchangeRate: numeric("shop_exchange_rate", { precision: 20, scale: 10 }),
    shopAnchorTotalMinor: bigint("shop_anchor_total_minor", { mode: "bigint" }),
    shopAnchorShopMinor: bigint("shop_anchor_shop_minor", { mode: "bigint" }),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.groupKey, t.orderId] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
  ],
);

/** A ledger rule an order breaks with a reason, open until a group or a person closes it (section 4). Ids and enums only. */
export const moneyFlags = base.table(
  "cm__money_flags",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    rule: text("rule").notNull(),
    lineId: uuid("line_id"),
    taxOwner: text("tax_owner").$type<"engine" | "stripe_kept">(),
    taxTxn: text("tax_txn"),
    taxRef: text("tax_ref"),
    openedSeq: integer("opened_seq").notNull(),
    openedAt: ts("opened_at").notNull().defaultNow(),
    closedSeq: integer("closed_seq"),
    closedAt: ts("closed_at"),
    closedByKind: text("closed_by_kind").$type<"entry" | "person" | "system">(),
    closedById: text("closed_by_id"),
    resolution: text("resolution").$type<"corrected" | "accepted" | "refunded" | "written_off" | "debt_approved">(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.orderId, t.lineId], foreignColumns: [orderLines.orgId, orderLines.orderId, orderLines.id] }),
    uniqueIndex("cm_mf_one_open").on(t.orgId, t.orderId, t.rule, t.lineId, t.taxOwner, t.taxTxn, t.taxRef).where(sql`closed_at is null`),
  ],
);

// 0839. Transactions and events already have a required provider discriminator.
function paymentRoute(
  name: string,
  t: { orgId: AnyPgColumn; providerAccountId: AnyPgColumn; merchantAccountId: AnyPgColumn }
    & ({ paymentProvider: AnyPgColumn } | { provider: AnyPgColumn }),
): PgTableExtraConfigValue[] {
  const provider = "provider" in t ? t.provider : t.paymentProvider;
  return [
    foreignKey({
      name: name + "_route_fk",
      columns: [t.orgId, provider, t.providerAccountId],
      foreignColumns: [paymentAccounts.orgId, paymentAccounts.paymentProvider, paymentAccounts.id],
    }),
    foreignKey({
      name: name + "_merchant_fk",
      columns: [t.orgId, provider, t.providerAccountId, t.merchantAccountId],
      foreignColumns: [paymentMerchantAccounts.orgId, paymentMerchantAccounts.paymentProvider, paymentMerchantAccounts.providerAccountId, paymentMerchantAccounts.id],
    }),
    check(name + "_route_pair", "provider" in t
      ? sql`num_nonnulls(provider_account_id, merchant_account_id) IN (0, 2)`
      : sql`num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)`),
  ];
}

export const paymentAccounts = base.table(
  "cm__payment_accounts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    merchantRef: text("merchant_ref").notNull(),
    authMode: text("auth_mode").$type<"byok" | "connect_standard" | "oauth_partner">().notNull().default("byok"),
    chargesEnabled: boolean("charges_enabled"),
    payoutsEnabled: boolean("payouts_enabled"),
    detailsSubmitted: boolean("details_submitted"),
    capabilitiesSyncedAt: ts("capabilities_synced_at"),
    lastDisconnectedAt: ts("last_disconnected_at"),
    live: boolean("live").notNull(),
    accepting: boolean("accepting").notNull().default(false),
    retiredAt: ts("retired_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_payment_account_provider_domain", sql`payment_provider IN ('stripe', 'braintree', 'adyen', 'nmi', 'authorizenet', 'paypal')`),
    check("cm__payment_accounts_auth_mode_ck", sql`auth_mode = 'byok' OR (auth_mode = 'connect_standard' AND payment_provider = 'stripe') OR (auth_mode = 'oauth_partner' AND payment_provider = 'paypal')`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.paymentProvider, t.id),
    unique().on(t.paymentProvider, t.live, t.merchantRef),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    uniqueIndex("cm_payment_active_connection").on(t.orgId, t.paymentProvider, t.live).where(sql`${t.retiredAt} IS NULL`),
  ],
);

export const stripeConnectStates = base.table(
  "cm__stripe_connect_states",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    stateSha256: text("state_sha256").notNull(),
    nonceSha256: text("nonce_sha256").notNull(),
    actorKeyId: uuid("actor_key_id").notNull(),
    live: boolean("live").notNull(),
    returnOrigin: text("return_origin").notNull(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: ts("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.stateSha256),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const paypalConnectStates = base.table(
  "cm__paypal_connect_states",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    stateSha256: text("state_sha256").notNull(),
    nonceSha256: text("nonce_sha256").notNull(),
    actorKeyId: uuid("actor_key_id").notNull(),
    live: boolean("live").notNull(),
    returnOrigin: text("return_origin").notNull(),
    expiresAt: ts("expires_at").notNull(),
    consumedAt: ts("consumed_at"),
    createdAt: ts("created_at").notNull().default(sql`clock_timestamp()`),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.stateSha256),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const paymentMerchantAccounts = base.table(
  "cm__payment_merchant_accounts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    providerAccountId: uuid("provider_account_id").notNull(),
    externalRef: text("external_ref").notNull(),
    currency: text("currency"),
    region: text("region"),
    isDefault: boolean("is_default").notNull().default(false),
    active: boolean("active").notNull().default(true),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.paymentProvider, t.providerAccountId, t.id),
    unique().on(t.orgId, t.providerAccountId, t.externalRef),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId], foreignColumns: [paymentAccounts.orgId, paymentAccounts.paymentProvider, paymentAccounts.id] }),
  ],
);

export const paymentRoutingRules = base.table(
  "cm__payment_routing_rules",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    priority: integer("priority").notNull(),
    name: text("name").notNull(),
    currency: char("currency", { length: 3 }),
    shippingCountry: char("shipping_country", { length: 2 }),
    billingCountry: char("billing_country", { length: 2 }),
    minTotalMinor: bigint("min_total_minor", { mode: "bigint" }),
    maxTotalMinor: bigint("max_total_minor", { mode: "bigint" }),
    channel: text("channel"),
    paymentMethodFamily: text("payment_method_family"),
    riskTag: text("risk_tag"),
    productTag: text("product_tag"),
    onInactiveTarget: text("on_inactive_target").$type<"skip_to_next" | "refuse">().notNull().default("skip_to_next"),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    providerAccountId: uuid("provider_account_id").notNull(),
    merchantAccountId: uuid("merchant_account_id").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    createdBy: text("created_by").notNull(),
    retiredAt: ts("retired_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    uniqueIndex("cm__payment_routing_rules_priority_ux").on(t.orgId, t.priority).where(sql`retired_at IS NULL`),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId],
      foreignColumns: [paymentMerchantAccounts.orgId, paymentMerchantAccounts.paymentProvider, paymentMerchantAccounts.providerAccountId, paymentMerchantAccounts.id] }),
  ],
);

export const paymentRoutingFallbacks = base.table(
  "cm__payment_routing_fallbacks",
  {
    orgId: uuid("org_id").notNull(),
    ruleId: uuid("rule_id").notNull(),
    position: smallint("position").notNull(),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    providerAccountId: uuid("provider_account_id").notNull(),
    merchantAccountId: uuid("merchant_account_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.ruleId, t.position] }),
    unique().on(t.orgId, t.ruleId, t.merchantAccountId),
    foreignKey({ columns: [t.orgId, t.ruleId], foreignColumns: [paymentRoutingRules.orgId, paymentRoutingRules.id] }),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId],
      foreignColumns: [paymentMerchantAccounts.orgId, paymentMerchantAccounts.paymentProvider, paymentMerchantAccounts.providerAccountId, paymentMerchantAccounts.id] }),
  ],
);

export const providerOperations = base.table(
  "cm__provider_operations",
  {
    orgId: uuid("org_id").notNull(),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    providerAccountId: uuid("provider_account_id").notNull(),
    merchantAccountId: uuid("merchant_account_id").notNull(),
    operationKey: text("operation_key").notNull(),
    operation: text("operation").notNull(),
    requestDigest: text("request_digest").notNull(),
    state: text("state").notNull(),
    remoteId: text("remote_id"),
    attemptFence: integer("attempt_fence").notNull().default(1),
    leaseUntil: ts("lease_until"),
    nextDueAt: ts("next_due_at"),
    lastErrorCode: text("last_error_code"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.operationKey] }),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId], foreignColumns: [paymentMerchantAccounts.orgId, paymentMerchantAccounts.paymentProvider, paymentMerchantAccounts.providerAccountId, paymentMerchantAccounts.id] }),
  ],
);

export const taxAccounts = base.table(
  "cm__tax_accounts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    taxProvider: text("tax_provider").$type<"none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates">().notNull(),
    accountRef: text("account_ref").notNull(),
    live: boolean("live").notNull().default(false),
    active: boolean("active").notNull().default(true),
    retiredAt: ts("retired_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.taxProvider, t.id),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const taxOperations = base.table(
  "cm__tax_operations",
  {
    orgId: uuid("org_id").notNull(),
    taxProvider: text("tax_provider").$type<"none" | "stripe_tax" | "avalara" | "taxjar" | "anrok" | "built_in_rates">().notNull(),
    taxAccountId: uuid("tax_account_id").notNull(),
    operationKey: text("operation_key").notNull(),
    operation: text("operation").notNull(),
    requestDigest: text("request_digest").notNull(),
    state: text("state").notNull(),
    remoteId: text("remote_id"),
    taxMinor: bigint("tax_minor", { mode: "bigint" }),
    currency: text("currency"),
    receiptSnapshot: jsonb("receipt_snapshot"),
    lastErrorCode: text("last_error_code"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.taxProvider, t.taxAccountId, t.operationKey] }),
    foreignKey({ columns: [t.orgId, t.taxProvider, t.taxAccountId], foreignColumns: [taxAccounts.orgId, taxAccounts.taxProvider, taxAccounts.id] }),
  ],
);

export const fraudAccounts = base.table(
  "cm__fraud_accounts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    fraudProvider: text("fraud_provider").$type<"signifyd" | "nofraud">().notNull(),
    accountRef: text("account_ref").notNull(),
    live: boolean("live").notNull().default(false),
    active: boolean("active").notNull().default(true),
    retiredAt: ts("retired_at"),
    guaranteeEnabled: boolean("guarantee_enabled").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_fraud_account_provider", sql`fraud_provider IN ('signifyd', 'nofraud')`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.fraudProvider, t.id),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
    uniqueIndex("cm_fraud_active_account").on(t.orgId, t.fraudProvider, t.live).where(sql`${t.retiredAt} IS NULL`),
  ],
);

export const fraudEvaluations = base.table(
  "cm__fraud_evaluations",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    fraudProvider: text("fraud_provider").$type<"signifyd" | "nofraud">().notNull(),
    fraudAccountId: uuid("fraud_account_id").notNull(),
    checkoutId: uuid("checkout_id"),
    orderId: uuid("order_id"),
    riskAssessmentId: uuid("risk_assessment_id"),
    mode: text("mode").$type<"pre_auth" | "post_auth">().notNull(),
    state: text("state").$type<"queued" | "submitted" | "decided" | "failed" | "cancelled" | "overridden">().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    providerCaseId: text("provider_case_id"),
    decision: text("decision").$type<"approve" | "review" | "decline">(),
    guarantee: text("guarantee").$type<"pending" | "approved" | "declined" | "submitted" | "won" | "lost">(),
    score: integer("score"),
    reasonCodes: text("reason_codes").array().notNull().default(sql`'{}'`),
    revision: integer("revision").notNull().default(0),
    providerRevision: text("provider_revision"),
    claimId: text("claim_id"),
    claimRevision: text("claim_revision"),
    holdApplied: boolean("hold_applied").notNull().default(false),
    decidedAt: ts("decided_at"),
    holdUntilDecision: boolean("hold_until_decision").notNull(),
    overrideActor: text("override_actor"),
    overrideReason: text("override_reason"),
    overriddenAt: ts("overridden_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_fraud_eval_mode", sql`mode IN ('pre_auth', 'post_auth')`),
    check("cm_fraud_eval_state", sql`state IN ('queued', 'submitted', 'decided', 'failed', 'cancelled', 'overridden')`),
    check("cm_fraud_eval_override_audit", sql`(state = 'overridden' AND override_actor IS NOT NULL AND btrim(override_actor) <> '' AND override_reason IS NOT NULL AND btrim(override_reason) <> '' AND overridden_at IS NOT NULL) OR (state <> 'overridden' AND override_actor IS NULL AND override_reason IS NULL AND overridden_at IS NULL)`),
    check("cm_fraud_eval_decision", sql`decision IS NULL OR decision IN ('approve', 'review', 'decline')`),
    check("cm_fraud_eval_decided", sql`state <> 'decided' OR (decision IS NOT NULL AND decided_at IS NOT NULL)`),
    check("cm_fraud_eval_guarantee", sql`guarantee IS NULL OR guarantee IN ('pending', 'approved', 'declined', 'submitted', 'won', 'lost')`),
    check("cm_fraud_eval_subject", sql`checkout_id IS NOT NULL OR order_id IS NOT NULL`),
    check("cm_fraud_eval_post_auth_order", sql`mode <> 'post_auth' OR order_id IS NOT NULL`),
    check("cm_fraud_eval_reasons", sql`cardinality(reason_codes) <= 32`),
    check("cm_fraud_eval_reason_format", sql`array_to_string(reason_codes, ',') ~ '^([A-Za-z0-9_.:-]+(,[A-Za-z0-9_.:-]+)*)?$' AND length(array_to_string(reason_codes, ',')) - length(replace(array_to_string(reason_codes, ','), ',', '')) = greatest(cardinality(reason_codes) - 1, 0)`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.fraudAccountId, t.idempotencyKey),
    foreignKey({ columns: [t.orgId, t.fraudProvider, t.fraudAccountId], foreignColumns: [fraudAccounts.orgId, fraudAccounts.fraudProvider, fraudAccounts.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }),
    foreignKey({ columns: [t.orgId, t.riskAssessmentId], foreignColumns: [orderRiskAssessments.orgId, orderRiskAssessments.id] }),
    uniqueIndex("cm_fraud_eval_case_ux").on(t.orgId, t.fraudAccountId, t.providerCaseId).where(sql`${t.providerCaseId} IS NOT NULL`),
    uniqueIndex("cm_fraud_eval_order_post_ux").on(t.orgId, t.fraudAccountId, t.orderId).where(sql`${t.mode} = 'post_auth' AND ${t.orderId} IS NOT NULL`),
    index("cm_fraud_eval_due_ix").on(t.orgId, t.state, t.updatedAt).where(sql`${t.state} IN ('queued', 'submitted')`),
    index("cm_fraud_eval_order_ix").on(t.orgId, t.orderId).where(sql`${t.orderId} IS NOT NULL`),
  ],
);

export const fraudOperations = base.table(
  "cm__fraud_operations",
  {
    orgId: uuid("org_id").notNull(),
    fraudProvider: text("fraud_provider").$type<"signifyd" | "nofraud">().notNull(),
    fraudAccountId: uuid("fraud_account_id").notNull(),
    operationKey: text("operation_key").notNull(),
    operation: text("operation").$type<"pre_auth" | "sale" | "fulfillment" | "return" | "cancellation" | "claim" | "retrieve" | "erasure">().notNull(),
    requestDigest: text("request_digest").notNull(),
    state: text("state").$type<"prepared" | "sent" | "confirmed" | "refused" | "unknown">().notNull(),
    remoteId: text("remote_id"),
    evaluationId: uuid("evaluation_id"),
    attemptFence: integer("attempt_fence").notNull().default(1),
    leaseUntil: ts("lease_until"),
    nextDueAt: ts("next_due_at"),
    lastErrorCode: text("last_error_code"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_fraud_op_state", sql`state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')`),
    check("cm_fraud_op_kind", sql`operation IN ('pre_auth', 'sale', 'fulfillment', 'return', 'cancellation', 'claim', 'retrieve', 'erasure')`),
    primaryKey({ columns: [t.orgId, t.fraudProvider, t.fraudAccountId, t.operationKey] }),
    foreignKey({ columns: [t.orgId, t.fraudProvider, t.fraudAccountId], foreignColumns: [fraudAccounts.orgId, fraudAccounts.fraudProvider, fraudAccounts.id] }),
    foreignKey({ columns: [t.orgId, t.evaluationId], foreignColumns: [fraudEvaluations.orgId, fraudEvaluations.id] }),
    index("cm_fraud_op_due_ix").on(t.orgId, t.nextDueAt).where(sql`${t.state} IN ('prepared', 'unknown')`),
  ],
);

function landedCostRoute(
  name: string,
  t: { orgId: AnyPgColumn; landedCostProvider: AnyPgColumn; landedCostAccountId: AnyPgColumn },
): PgTableExtraConfigValue[] {
  return [
    foreignKey({
      name: name + "_landed_cost_fk",
      columns: [t.orgId, t.landedCostProvider, t.landedCostAccountId],
      foreignColumns: [landedCostAccounts.orgId, landedCostAccounts.landedCostProvider, landedCostAccounts.id],
    }),
    check(name + "_landed_cost_pair", sql`num_nonnulls(landed_cost_provider, landed_cost_account_id) IN (0, 2)`),
  ];
}

export const landedCostAccounts = base.table(
  "cm__landed_cost_accounts",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    landedCostProvider: text("landed_cost_provider").$type<"zonos">().notNull(),
    accountRef: text("account_ref").notNull(),
    live: boolean("live").notNull().default(false),
    active: boolean("active").notNull().default(true),
    retiredAt: ts("retired_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_landed_cost_account_provider", sql`landed_cost_provider IN ('zonos')`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.landedCostProvider, t.id),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const landedCostQuotes = base.table(
  "cm__landed_cost_quotes",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    landedCostProvider: text("landed_cost_provider").$type<"zonos">().notNull(),
    landedCostAccountId: uuid("landed_cost_account_id").notNull(),
    checkoutId: uuid("checkout_id").notNull(),
    remoteQuoteId: text("remote_quote_id"),
    incoterm: text("incoterm").$type<"DDP" | "DAP">().notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    dutyMinor: bigint("duty_minor", { mode: "bigint" }).notNull(),
    importTaxMinor: bigint("import_tax_minor", { mode: "bigint" }).notNull(),
    customsFeeMinor: bigint("customs_fee_minor", { mode: "bigint" }).notNull(),
    lineSnapshot: jsonb("line_snapshot").notNull(),
    guaranteed: boolean("guaranteed").notNull().default(false),
    expiresAt: ts("expires_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t): PgTableExtraConfigValue[] => [
    check("cm_landed_cost_quote_incoterm", sql`incoterm IN ('DDP', 'DAP')`),
    check("cm_landed_cost_quote_amounts", sql`duty_minor >= 0 AND import_tax_minor >= 0 AND customs_fee_minor >= 0`),
    primaryKey({ columns: [t.orgId, t.id] }),
    unique("cm_landed_cost_quote_checkout_ux").on(t.orgId, t.id, t.checkoutId),
    foreignKey({ columns: [t.orgId, t.landedCostProvider, t.landedCostAccountId], foreignColumns: [landedCostAccounts.orgId, landedCostAccounts.landedCostProvider, landedCostAccounts.id] }),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }),
    index("cm_landed_cost_quote_checkout_ix").on(t.orgId, t.checkoutId),
  ],
);

export const landedCostOperations = base.table(
  "cm__landed_cost_operations",
  {
    orgId: uuid("org_id").notNull(),
    landedCostProvider: text("landed_cost_provider").$type<"zonos">().notNull(),
    landedCostAccountId: uuid("landed_cost_account_id").notNull(),
    operationKey: text("operation_key").notNull(),
    operation: text("operation").$type<"quote" | "commit" | "cancel" | "drawback" | "waive">().notNull(),
    requestDigest: text("request_digest").notNull(),
    state: text("state").$type<"prepared" | "sent" | "confirmed" | "refused" | "unknown">().notNull(),
    remoteId: text("remote_id"),
    orderId: uuid("order_id"),
    attemptFence: integer("attempt_fence").notNull().default(1),
    leaseUntil: ts("lease_until"),
    nextDueAt: ts("next_due_at"),
    lastErrorCode: text("last_error_code"),
    waivedBy: text("waived_by"),
    waiveReason: text("waive_reason"),
    waiveRefundId: uuid("waive_refund_id"),
    dapDisclosedAt: ts("dap_disclosed_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("cm_landed_cost_op_state", sql`state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')`),
    check("cm_landed_cost_op_kind", sql`operation IN ('quote', 'commit', 'cancel', 'drawback', 'waive')`),
    check("cm_landed_cost_op_waive_local", sql`operation <> 'waive' OR (state = 'confirmed' AND order_id IS NOT NULL AND remote_id IS NULL)`),
    check("cm_landed_cost_op_waive_audit", sql`num_nonnulls(CASE WHEN waived_by ~ '\\S' THEN waived_by END, CASE WHEN waive_reason ~ '\\S' THEN waive_reason END, waive_refund_id, dap_disclosed_at) = CASE WHEN operation = 'waive' THEN 4 ELSE 0 END AND (operation = 'waive' OR (waived_by IS NULL AND waive_reason IS NULL))`),
    primaryKey({ columns: [t.orgId, t.landedCostProvider, t.landedCostAccountId, t.operationKey] }),
    foreignKey({ columns: [t.orgId, t.landedCostProvider, t.landedCostAccountId], foreignColumns: [landedCostAccounts.orgId, landedCostAccounts.landedCostProvider, landedCostAccounts.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    foreignKey({ name: "cm_landed_cost_op_waive_refund_fk", columns: [t.orgId, t.orderId, t.waiveRefundId], foreignColumns: [refunds.orgId, refunds.orderId, refunds.id] }),
    index("cm_landed_cost_op_order_ix").on(t.orgId, t.orderId),
    uniqueIndex("cm_landed_cost_op_waive_once").on(t.orgId, t.orderId).where(sql`operation = 'waive'`),
  ],
);

export const paymentConsents = base.table(
  "cm__payment_consents",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    customerId: uuid("customer_id").notNull(),
    scope: text("scope").notNull(),
    version: text("version").notNull(),
    textHash: text("text_hash").notNull(),
    acceptedAt: ts("accepted_at").notNull(),
    revokedAt: ts("revoked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const paymentSnapshots = base.table(
  "cm__payment_snapshots",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    money: jsonb("money").notNull(),
    lines: jsonb("lines").notNull(),
    tax: jsonb("tax").notNull(),
    currency: text("currency").notNull(),
    customerDetailsCiphertext: bytea("customer_details_ciphertext"),
    erasedAt: ts("erased_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId], foreignColumns: [shops.orgId] }),
  ],
);

export const providerPayouts = base.table(
  "cm__provider_payouts",
  {
    orgId: uuid("org_id").notNull(),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    providerAccountId: uuid("provider_account_id").notNull(),
    merchantAccountId: uuid("merchant_account_id").notNull(),
    providerPayoutId: text("provider_payout_id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull().default(sql`nextval('base.cm__payouts_legacy_id_seq')`),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    arrivalDate: ts("arrival_date"),
    transactionsSyncedAt: ts("transactions_synced_at"),
    providerCreatedAt: ts("provider_created_at").notNull(),
    automatic: boolean("automatic"),
    livemode: boolean("livemode").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerPayoutId] }),
    unique().on(t.orgId, t.legacyId),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId], foreignColumns: [paymentMerchantAccounts.orgId, paymentMerchantAccounts.paymentProvider, paymentMerchantAccounts.providerAccountId, paymentMerchantAccounts.id] }),
    uniqueIndex("cm__provider_payouts_legacy_id_ux").on(t.orgId, t.legacyId)
      .where(sql`legacy_id IS NOT NULL`),
    index("cm__provider_payouts_created_ix").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerCreatedAt.desc()),
  ],
);

export const providerBalanceTransactions = base.table(
  "cm__provider_balance_transactions",
  {
    orgId: uuid("org_id").notNull(),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    providerAccountId: uuid("provider_account_id").notNull(),
    merchantAccountId: uuid("merchant_account_id").notNull(),
    providerBalanceTxnId: text("provider_balance_txn_id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).notNull().default(sql`nextval('base.cm__balance_transactions_legacy_id_seq')`),
    providerPayoutId: text("provider_payout_id"),
    orderId: uuid("order_id"),
    sourceId: text("source_id"),
    sourceKind: text("source_kind"),
    providerType: text("provider_type").notNull(),
    type: text("type"),
    reportingCategory: text("reporting_category"),
    presentmentMinor: bigint("presentment_minor", { mode: "bigint" }),
    presentmentCurrency: text("presentment_currency"),
    grossMinor: bigint("gross_minor", { mode: "bigint" }).notNull(),
    feeMinor: bigint("fee_minor", { mode: "bigint" }).notNull(),
    netMinor: bigint("net_minor", { mode: "bigint" }).notNull(),
    currency: text("currency").notNull(),
    fxRate: text("fx_rate"),
    status: text("status").notNull(),
    providerCreatedAt: ts("provider_created_at").notNull(),
    availableOn: ts("available_on"),
    providerChargeId: text("provider_charge_id"),
    providerPaymentId: text("provider_payment_id"),
    providerRefundId: text("provider_refund_id"),
    providerDisputeId: text("provider_dispute_id"),
    livemode: boolean("livemode").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerBalanceTxnId] }),
    unique().on(t.orgId, t.legacyId),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId], foreignColumns: [paymentMerchantAccounts.orgId, paymentMerchantAccounts.paymentProvider, paymentMerchantAccounts.providerAccountId, paymentMerchantAccounts.id] }),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerPayoutId], foreignColumns: [providerPayouts.orgId, providerPayouts.paymentProvider, providerPayouts.providerAccountId, providerPayouts.merchantAccountId, providerPayouts.providerPayoutId] }),
    uniqueIndex("cm__provider_balance_transactions_legacy_id_ux").on(t.orgId, t.legacyId)
      .where(sql`legacy_id IS NOT NULL`),
    index("cm__provider_balance_txns_created_ix").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerCreatedAt.desc()),
    index("cm__provider_balance_txns_payout_ix").on(t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.providerPayoutId)
      .where(sql`provider_payout_id IS NOT NULL`),
  ],
);

export const providerFinanceState = base.table(
  "cm__provider_finance_state",
  {
    orgId: uuid("org_id").notNull(),
    paymentProvider: text("payment_provider").$type<PaymentProviderId>().notNull(),
    providerAccountId: uuid("provider_account_id").notNull(),
    merchantAccountId: uuid("merchant_account_id").notNull(),
    feed: text("feed").notNull(),
    syncLeaseUntil: ts("sync_lease_until"),
    cursor: text("cursor"),
    pageCursor: text("page_cursor"),
    watermark: ts("watermark"),
    isOwner: boolean("is_owner").notNull().default(false),
    available: jsonb("available"),
    pending: jsonb("pending"),
    syncedAt: ts("synced_at"),
    attemptedAt: ts("attempted_at"),
    lastError: text("last_error"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId, t.feed] }),
    foreignKey({ columns: [t.orgId, t.paymentProvider, t.providerAccountId, t.merchantAccountId], foreignColumns: [paymentMerchantAccounts.orgId, paymentMerchantAccounts.paymentProvider, paymentMerchantAccounts.providerAccountId, paymentMerchantAccounts.id] }),
  ],
);

export const privacySettings = base.table(
  "cm__privacy_settings",
  {
    orgId: uuid("org_id").primaryKey().references(() => shops.orgId),
    bannerEnabled: boolean("banner_enabled").notNull().default(false),
    bannerRegions: text("banner_regions").array().notNull().default(sql`ARRAY['EEA', 'UK']::text[]`),
    bannerPosition: text("banner_position").notNull().default("bottom_bar"),
    bannerTheme: text("banner_theme").notNull().default("light"),
    bannerBgHex: text("banner_bg_hex").notNull().default("#ffffff"),
    bannerTextHex: text("banner_text_hex").notNull().default("#111827"),
    bannerButtonHex: text("banner_button_hex").notNull().default("#111827"),
    bannerHeading: text("banner_heading").notNull().default("We value your privacy"),
    bannerBody: text("banner_body").notNull().default("We use cookies to improve your browsing experience and analyze traffic."),
    bannerAcceptLabel: text("banner_accept_label").notNull().default("Accept all"),
    bannerDeclineLabel: text("banner_decline_label").notNull().default("Decline"),
    bannerPreferencesLabel: text("banner_preferences_label").notNull().default("Preferences"),
    optOutEnabled: boolean("opt_out_enabled").notNull().default(false),
    optOutRegions: text("opt_out_regions").array().notNull().default(sql`ARRAY['US_CA', 'US_CO', 'US_CT', 'US_VA', 'US_UT']::text[]`),
    optOutHeading: text("opt_out_heading").notNull().default("Your privacy choices"),
    optOutBody: text("opt_out_body").notNull().default("Manage whether your personal information may be shared for targeted advertising."),
    optOutPageSlug: text("opt_out_page_slug").notNull().default("do-not-sell"),
    checkoutEmailMarketingEnabled: boolean("checkout_email_marketing_enabled").notNull().default(true),
    version: integer("version").notNull().default(1),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
);

export const abandonedCheckoutOps = base.table(
  "cm__abandoned_checkout_ops",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    checkoutId: uuid("checkout_id").notNull(),
    archivedAt: ts("archived_at"),
    staffNote: text("staff_note"),
    blockedReason: text("blocked_reason"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.checkoutId] }),
    foreignKey({ columns: [t.orgId, t.checkoutId], foreignColumns: [checkouts.orgId, checkouts.id] }).onDelete("cascade"),
    index("cm__abandoned_checkout_ops_archived_ix").on(t.orgId, t.archivedAt).where(sql`archived_at IS NOT NULL`),
  ],
);

/** db/0889: a saved custom report: a declarative spec (src/reports/custom.ts) that compiles to bound-parameter SQL, never stored SQL. */
export type CustomReportSpec = Record<string, unknown>;
export const customReports = base.table(
  "cm__custom_reports",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    dataset: text("dataset").$type<"sales" | "orders" | "products" | "customers" | "inventory">().notNull(),
    spec: jsonb("spec").$type<CustomReportSpec>().notNull(),
    createdBy: text("created_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index("cm__custom_reports_org_name_ix").on(t.orgId, sql`lower(${t.name})`, t.id),
  ],
);

export const marketCatalogExclusions = base.table(
  "cm__market_catalog_exclusions",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    marketId: uuid("market_id").notNull(),
    productId: uuid("product_id").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.marketId, t.productId] }),
    foreignKey({ columns: [t.orgId, t.marketId], foreignColumns: [markets.orgId, markets.id] }).onDelete("cascade"),
    foreignKey({ columns: [t.orgId, t.productId], foreignColumns: [products.orgId, products.id] }).onDelete("cascade"),
  ],
);

export type ChannelKind = "online_store" | "google" | "meta" | "tiktok" | "pinterest" | "acp" | "headless" | "custom";

export const channels = base.table(
  "cm__channels",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    id: uuid("id").notNull(),
    handle: text("handle").notNull(),
    name: text("name").notNull(),
    kind: text("kind").$type<ChannelKind>().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    autoPublish: boolean("auto_publish").notNull().default(true),
    settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique("cm__channels_org_id_handle_key").on(t.orgId, t.handle),
  ],
);

export const channelPublications = base.table(
  "cm__channel_publications",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    channelId: uuid("channel_id").notNull(),
    resourceType: text("resource_type").$type<"product" | "collection">().notNull(),
    resourceId: uuid("resource_id").notNull(),
    published: boolean("published").notNull().default(true),
    publishedAt: ts("published_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.channelId, t.resourceType, t.resourceId] }),
    foreignKey({ columns: [t.orgId, t.channelId], foreignColumns: [channels.orgId, channels.id] }).onDelete("cascade"),
    index("cm__channel_publications_resource_ix").on(t.orgId, t.resourceType, t.resourceId),
    index("cm__channel_publications_channel_ix").on(t.orgId, t.channelId, t.resourceType, t.published),
  ],
);

export const taxOverrides = base.table(
  "cm__tax_overrides",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    id: uuid("id").notNull(),
    kind: text("kind").$type<"collection" | "shipping">().notNull(),
    countryCode: text("country_code").notNull(),
    regionCode: text("region_code"),
    collectionId: uuid("collection_id"),
    rateBp: integer("rate_bp").notNull(),
    label: text("label").notNull().default(""),
    active: boolean("active").notNull().default(true),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.collectionId], foreignColumns: [collections.orgId, collections.id] }).onDelete("cascade"),
    index("cm__tax_overrides_country_ix").on(t.orgId, t.countryCode, t.kind),
  ],
);
// db/0882_post_purchase_upsells.sql
export type PostPurchaseOfferStatus = "pending" | "charged" | "requires_action" | "failed" | "expired";
export const postPurchaseOffers = base.table(
  "cm__post_purchase_offers",
  {
    orgId: uuid("org_id").notNull().references(() => shops.orgId),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    checkoutId: uuid("checkout_id").notNull(),
    blockId: text("block_id").notNull(),
    variantId: uuid("variant_id").notNull(),
    quantity: integer("quantity").notNull(),
    unitMinor: bigint("unit_minor", { mode: "bigint" }).notNull(),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull(),
    totalMinor: bigint("total_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").$type<PostPurchaseOfferStatus>().notNull().default("pending"),
    provider: text("provider").notNull(),
    providerPaymentId: text("provider_payment_id"),
    orderLineId: uuid("order_line_id"),
    editId: uuid("edit_id"),
    errorCode: text("error_code"),
    createdAt: ts("created_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    unique("cm__post_purchase_offers_idempotency_ux").on(t.orgId, t.orderId, t.idempotencyKey),
    index("cm__post_purchase_offers_pending_ix").on(t.createdAt).where(sql`status = 'pending'`),
    index("cm__post_purchase_offers_refund_due_ix").on(t.completedAt).where(sql`error_code = 'refund_due'`),
  ],
);

export const TRANSLATABLE_RESOURCE_TYPES = ["product", "product_variant", "collection", "page", "article", "shop_policy", "metaobject", "menu", "menu_item", "metafield"] as const;
export type TranslatableResourceType = (typeof TRANSLATABLE_RESOURCE_TYPES)[number];

export const translations = base.table(
  "cm__translations",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    resourceType: text("resource_type").$type<TranslatableResourceType>().notNull(),
    resourceId: uuid("resource_id").notNull(),
    locale: text("locale").notNull(),
    marketId: uuid("market_id"),
    key: text("key").notNull(),
    value: text("value").notNull(),
    sourceDigest: text("source_digest").notNull(),
    outdated: boolean("outdated").notNull().default(false),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.marketId], foreignColumns: [markets.orgId, markets.id] }).onDelete("cascade"),
    uniqueIndex("cm__translations_key_ux").on(t.orgId, t.resourceType, t.resourceId, t.locale, sql`coalesce(market_id, '00000000-0000-0000-0000-000000000000'::uuid)`, t.key),
    index("cm__translations_locale_ix").on(t.orgId, t.locale, t.resourceType, t.resourceId),
  ],
);

/** db/0892: a shopper waiting for an out-of-stock variant. `emailNormalized` is the lower-cased address; one `waiting` row per shopper and variant. */
export const backInStockSubscriptions = base.table(
  "cm__back_in_stock_subscriptions",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    variantId: uuid("variant_id").notNull(),
    email: text("email").notNull(),
    emailNormalized: text("email_normalized").notNull(),
    locale: text("locale"),
    status: text("status").$type<"waiting" | "notified" | "unsubscribed">().notNull().default("waiting"),
    notifiedAt: ts("notified_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.variantId], foreignColumns: [variants.orgId, variants.id] }).onDelete("cascade"),
    uniqueIndex("cm__back_in_stock_waiting_ux").on(t.orgId, t.variantId, t.emailNormalized).where(sql`status = 'waiting'`),
    index("cm__back_in_stock_variant_status_ix").on(t.orgId, t.variantId, t.status, t.createdAt),
    index("cm__back_in_stock_email_ix").on(t.orgId, t.emailNormalized),
  ],
);
/** db/0893: one shipment of a placed order. orders.shipping_minor is the sum of price_minor, and shipping_tax_minor of tax_minor. */
export const orderShippingLines = base.table(
  "cm__order_shipping_lines",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    groupKey: text("group_key").notNull(),
    title: text("title").notNull(),
    rateId: text("rate_id"),
    kind: text("kind").$type<"shipping" | "local_delivery" | "pickup">().notNull().default("shipping"),
    priceMinor: bigint("price_minor", { mode: "bigint" }).notNull(),
    taxMinor: bigint("tax_minor", { mode: "bigint" }).notNull().default(0n),
    currency: char("currency", { length: 3 }).notNull(),
    locationId: uuid("location_id"),
    profileId: uuid("profile_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    uniqueIndex("cm__order_shipping_lines_order_ux").on(t.orgId, t.orderId, t.groupKey),
  ],
);

/** db/0894: the JSONL of variables a bulk mutation reads, uploaded once to a signed link. `appId` is the app that made it (null for a staff or agent key). */
export const stagedUploads = base.table(
  "cm__staged_uploads",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    appId: uuid("app_id"),
    resource: text("resource").$type<"BULK_MUTATION_VARIABLES">().notNull(),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    storageKey: text("storage_key"),
    contentFallback: text("content_fallback"),
    uploadTokenSha256: text("upload_token_sha256").notNull(),
    byteSize: bigint("byte_size", { mode: "number" }),
    uploadedAt: ts("uploaded_at"),
    expiresAt: ts("expires_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.id] })],
);

export type BulkOperationStatus = "created" | "running" | "canceling" | "canceled" | "completed" | "failed" | "expired";
export type BulkOperationErrorCode = "ACCESS_DENIED" | "INTERNAL_SERVER_ERROR" | "TIMEOUT";

/**
 * db/0894: a bulk query or mutation (Shopify's BulkOperation). The worker runs it as `actor` with `actorScopes` and `canReadPii` as they were at submission.
 * At most one created, running or canceling operation per shop, app and type.
 */
export const bulkOperations = base.table(
  "cm__bulk_operations",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    legacyId: bigint("legacy_id", { mode: "bigint" }).generatedByDefaultAsIdentity(),
    appId: uuid("app_id"),
    type: text("type").$type<"query" | "mutation">().notNull(),
    status: text("status").$type<BulkOperationStatus>().notNull().default("created"),
    errorCode: text("error_code").$type<BulkOperationErrorCode>(),
    query: text("query").notNull(),
    groupObjects: boolean("group_objects").notNull().default(false),
    stagedUploadId: uuid("staged_upload_id"),
    /** The governance Actor that submitted it (src/governance/port.ts). */
    actor: jsonb("actor").$type<Record<string, unknown>>().notNull(),
    actorScopes: text("actor_scopes").array().notNull().default(sql`'{}'`),
    canReadPii: boolean("can_read_pii").notNull().default(false),
    objectCount: bigint("object_count", { mode: "number" }).notNull().default(0),
    rootObjectCount: bigint("root_object_count", { mode: "number" }).notNull().default(0),
    fileSize: bigint("file_size", { mode: "number" }),
    storageKey: text("storage_key"),
    partialStorageKey: text("partial_storage_key"),
    resultFallback: text("result_fallback"),
    partialFallback: text("partial_fallback"),
    downloadTokenSha256: text("download_token_sha256"),
    urlExpiresAt: ts("url_expires_at"),
    leaseUntil: ts("lease_until"),
    /** A fresh value at every claim: only the worker holding it heartbeats or ends the operation. */
    leaseToken: uuid("lease_token"),
    createdAt: ts("created_at").notNull().defaultNow(),
    startedAt: ts("started_at"),
    completedAt: ts("completed_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    unique().on(t.orgId, t.legacyId),
    uniqueIndex("cm__bulk_operations_active_ux").on(t.orgId, sql`coalesce(app_id, '00000000-0000-0000-0000-000000000000'::uuid)`, t.type)
      .where(sql`status IN ('created', 'running', 'canceling')`),
    index("cm__bulk_operations_claim_ix").on(t.status, t.leaseUntil, t.createdAt).where(sql`status IN ('created', 'running', 'canceling')`),
    index("cm__bulk_operations_created_ix").on(t.orgId, t.createdAt),
  ],
);

/** db/0895: what an order bought on a pre-order or trial plan still owes, and how it is collected (src/orders/deferred-balance.ts). */
export const orderPaymentSchedules = base.table(
  "cm__order_payment_schedules",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    orderId: uuid("order_id").notNull(),
    paymentTermsType: text("payment_terms_type").$type<"FIXED" | "FULFILLMENT" | "RECEIPT">().notNull().default("FIXED"),
    amountMinor: bigint("amount_minor", { mode: "bigint" }).notNull(),
    currency: char("currency", { length: 3 }).notNull(),
    dueAt: ts("due_at"),
    status: text("status").$type<"pending" | "overdue" | "paid" | "cancelled">().notNull().default("pending"),
    stripeCustomerId: text("stripe_customer_id"),
    stripePaymentMethodId: text("stripe_payment_method_id"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: ts("next_attempt_at"),
    lastError: text("last_error"),
    paymentSessionId: text("payment_session_id"),
    paymentSessionExpiresAt: ts("payment_session_expires_at"),
    paymentUrl: text("payment_url"),
    paymentIntentId: text("payment_intent_id"),
    paidAt: ts("paid_at"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    foreignKey({ columns: [t.orgId, t.orderId], foreignColumns: [orders.orgId, orders.id] }),
    index("cm__order_payment_schedules_order_ix").on(t.orgId, t.orderId, t.createdAt),
    index("cm__order_payment_schedules_due_ix").on(t.orgId, t.nextAttemptAt, t.id).where(sql`status IN ('pending', 'overdue') AND next_attempt_at IS NOT NULL`),
  ],
);

/** db/0897: one on-demand or scheduled tenant export kept in private storage (or as text in the row when the storage cannot keep a private file). */
export const backupSnapshots = base.table(
  "cm__backup_snapshots",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    id: uuid("id").notNull(),
    trigger: text("trigger").$type<"manual" | "scheduled">().notNull(),
    status: text("status").$type<"pending" | "completed" | "failed">().notNull(),
    format: text("format").notNull().default("archway.commerce.tenant_export.v1"),
    tableCount: integer("table_count").notNull().default(0),
    rowCount: bigint("row_count", { mode: "bigint" }).notNull().default(0n),
    byteSize: bigint("byte_size", { mode: "bigint" }).notNull().default(0n),
    manifestSha256: text("manifest_sha256"),
    storageKey: text("storage_key"),
    contentFallback: text("content_fallback"),
    downloadTokenSha256: text("download_token_sha256"),
    errorCode: text("error_code"),
    createdBy: text("created_by"),
    createdAt: ts("created_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
    expiresAt: ts("expires_at"),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.id] }),
    index("cm__backup_snapshots_created_ix").on(t.orgId, t.createdAt.desc(), t.id),
  ],
);

/** db/0897: a shop's backup schedule. At most one row per shop. */
export const backupSchedules = base.table(
  "cm__backup_schedules",
  {
    orgId: uuid("org_id").primaryKey().references(() => orgs.id),
    enabled: boolean("enabled").notNull().default(false),
    cadence: text("cadence").$type<"daily" | "weekly">().notNull().default("weekly"),
    retentionDays: integer("retention_days").notNull().default(30),
    lastRunAt: ts("last_run_at"),
    nextRunAt: ts("next_run_at"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
);

/** db/0901: durable idempotency receipts for transactional declarative shop config applies. */
export const configApplyReceipts = base.table(
  "cm__config_apply_receipts",
  {
    orgId: uuid("org_id").notNull().references(() => orgs.id),
    idempotencyKeySha256: text("idempotency_key_sha256").notNull(),
    requestFingerprintSha256: text("request_fingerprint_sha256").notNull(),
    actorId: text("actor_id").notNull(),
    actorKind: text("actor_kind").$type<"person" | "agent">().notNull(),
    planHash: text("plan_hash").notNull(),
    beforeRevision: text("before_revision").notNull(),
    afterRevision: text("after_revision").notNull(),
    afterContentSha256: text("after_content_sha256").notNull(),
    destructiveCount: integer("destructive_count").notNull().default(0),
    applied: boolean("applied").notNull(),
    receiptJson: jsonb("receipt_json").$type<Record<string, unknown>>().notNull(),
    effectiveConfig: jsonb("effective_config").$type<Record<string, unknown>>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.idempotencyKeySha256] })],
);
