// What the checkout and thank-you pages tell the browser about the order, in the shape of Shopify's customer-event
// `data.checkout`. The page's analytics module (assets/analytics.js) copies only the fields it knows from this object.
// Nothing secret goes in: not the cart key, not the Stripe client secret. `token` is the checkout's own id. The addresses and phone are here for the
// page to gate: an event carries them only with marketing consent (analytics.js buildEvent), and the collector never stores them.
import { and, eq, lt, sql, type SQL } from "drizzle-orm";
import { prepared } from "../db/prepared.ts";
import type { Db } from "../db/client.ts";
import { customers, orders } from "../db/schema.ts";
import { decimal } from "../format.ts";
import { multiplyMinor, numberAsMinor, subtractMinor, sumMinor } from "../money/money.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { DeliveryAddress } from "../db/schema.ts";
import { visibleLineAttributes } from "../line-attributes.ts";
import { hasStill, stillUrl } from "../catalog/media-view.ts";
import type { Created } from "./start.ts";

/** Shopify's MoneyV2: the amount in major units, and its currency. */
type MoneyV2 = { amount: number; currencyCode: string };
const price = (minor: bigint | string, currency: string): MoneyV2 => ({ amount: Number(decimal(BigInt(minor), currency)), currencyCode: currency });

type Attribute = { key: string; value: string };
type DiscountApplication = { title: string; type: "DISCOUNT_CODE"; allocationMethod: "ACROSS"; targetSelection: "ALL"; targetType: "LINE_ITEM"; value: { amount: number; currencyCode: string } | { percentage: number } };
export type AnalyticsAddress = {
  firstName: string | null; lastName: string | null; address1: string | null; address2: string | null; city: string | null;
  province: string | null; provinceCode: string | null; zip: string | null; country: string | null; countryCode: string | null; phone: string | null;
};

export type AnalyticsLine = {
  id: string;
  quantity: number;
  title: string;
  /** What the line costs after its discounts. */
  finalLinePrice: MoneyV2;
  discountAllocations: { amount: MoneyV2; discountApplication: DiscountApplication }[];
  /** The line's attributes the shopper sees (an engraving): underscore keys and blank values stay out, as on the page (line-attributes.ts). */
  properties: Attribute[];
  variant: {
    id: string; title: string; sku: string | null; price: MoneyV2; image: { src: string } | null;
    product: { id: string; title: string; url: string; type: string; vendor: string };
  };
};
export type AnalyticsCheckout = {
  checkout_experiments?: Record<string, string>;
  token: string;
  currencyCode: string;
  subtotalPrice: MoneyV2;
  shippingLine: { price: MoneyV2 };
  totalTax: MoneyV2;
  totalPrice: MoneyV2;
  discountsAmount: MoneyV2;
  discountApplications: DiscountApplication[];
  /** The checkout's attributes the shopper could see: the hidden ones (_accepts_marketing, the page phone) and blank ones stay out. */
  attributes: Attribute[];
  lineItems: AnalyticsLine[];
  order?: { id: string; customer: { id: string; isFirstOrder: boolean } | null };
  shippingAddress?: AnalyticsAddress | null;
  billingAddress?: AnalyticsAddress | null;
  phone?: string | null;
};

type CatalogEntry = { variant: string; product: string; handle: string; productType: string; vendor: string; image: string | null };

type Thumbnail = { url: string; alt: string | null };
export type LegacyIds = Map<string, CatalogEntry>;

type CatalogRow = Omit<CatalogEntry, "image"> & { id: string; productId: string; image: Thumbnail | null };
/** What the catalog read answers: the lines' variants with their own image, and the first image of each product a thumbnail may fall back to. */
export type Catalog = { items: CatalogRow[]; images: (Thumbnail & { productId: string })[] };
export const CATALOG_SMALL_LIMIT = 4;
export type SmallUuidSlots = [string | null, string | null, string | null, string | null];
export const padUuidSlots = (ids: readonly string[]): SmallUuidSlots => [ids[0] ?? null, ids[1] ?? null, ids[2] ?? null, ids[3] ?? null];

// PK-lookup laterals with LIMIT 1 keep PostgreSQL from pulling up cm__products / cm__media into full-table Seq Scans
// under generic plans, and splitting product-fallback images into two indexed branches avoids scanning cm__media on
// `$3 || array(...)`. Small checkouts (<= 4 lines) bind 4 scalar slots so PG knows the array cardinality at generic-plan time.
function catalogCtes(variantFilter: SQL, productFilter: SQL) {
  return sql`
  items as materialized (
    select v.id, v.legacy_id::text as variant, p.id as "productId", p.legacy_id::text as product,
      p.handle, p.product_type as "productType", p.vendor,
      case when m.id is not null then json_build_object('url', ${stillUrl(sql`m`)}, 'alt', m.alt) end as image
    from base.cm__variants v
    join lateral (
      select p0.id, p0.legacy_id, p0.handle, p0.product_type, p0.vendor
      from base.cm__products p0 where p0.org_id = v.org_id and p0.id = v.product_id limit 1
    ) p on true
    left join lateral (
      select m0.id, m0.kind, m0.url, m0.preview_url, m0.alt
      from base.cm__media m0 where v.media_id is not null and m0.org_id = v.org_id and m0.id = v.media_id and ${hasStill(sql`m0`)} limit 1
    ) m on true
    where v.org_id = $1 and ${variantFilter}
  ), images as (
    select distinct on (product_id) product_id as "productId", url, alt
    from (
      select m.product_id, ${stillUrl(sql`m`)} as url, m.alt,
        (m.kind = 'image') as is_img, m.position, m.legacy_id
      from base.cm__media m
      where m.org_id = $1 and ${productFilter} and ${hasStill(sql`m`)}
      union all
      select m.product_id, ${stillUrl(sql`m`)} as url, m.alt,
        (m.kind = 'image') as is_img, m.position, m.legacy_id
      from (select distinct "productId" as pid from items where image is null) missing
      join base.cm__media m on m.org_id = $1 and m.product_id = missing.pid and ${hasStill(sql`m`)}
    ) all_m
    order by product_id, is_img desc, position, legacy_id
  )`;
}

/**
 * The catalog read's CTEs, over $1 (the org), $2 (the variants) and $3 (the products of the lines): `items` and `images` (see Catalog). The page
 * read (page-data.ts) runs them in its own statement, so the pages need no read of their own for the thumbnails.
 */
export const CATALOG_CTES = catalogCtes(sql`v.id = any($2::uuid[])`, sql`m.product_id = any($3::uuid[])`);
/** Fixed-arity variant of CATALOG_CTES for up to 4 variants ($2..$5) and 4 products ($6..$9), caching a Seq-Scan-free generic plan. */
export const CATALOG_CTES_SMALL = catalogCtes(
  sql`v.id = any(array[$2::uuid, $3::uuid, $4::uuid, $5::uuid])`,
  sql`m.product_id = any(array[$6::uuid, $7::uuid, $8::uuid, $9::uuid])`,
);

const catalogSelect = (ctes: SQL) => sql`
  with ${ctes}
  select coalesce((select json_agg(i) from items i), '[]') as items,
    coalesce((select json_agg(m) from images m), '[]') as images`;
const lineCatalog = prepared<[orgId: string, variants: string[], products: string[]], Catalog>("checkout_catalog", catalogSelect(CATALOG_CTES));
const lineCatalogSmall = prepared<[orgId: string, ...SmallUuidSlots, ...SmallUuidSlots], Catalog>("checkout_catalog_small", catalogSelect(CATALOG_CTES_SMALL));

type ImageLine = { variantId: string | null; productId: string | null };

/** Catalog ids and thumbnails share a read. Analytics uses the current product, the page the product on the line. */
export async function checkoutCatalog(db: Db, orgId: string, lines: ImageLine[]) {
  const { variants, products } = catalogKeys(lines);
  if (!variants.length) return catalogOf(lines, null);
  const [row] = variants.length <= CATALOG_SMALL_LIMIT && products.length <= CATALOG_SMALL_LIMIT
    ? await lineCatalogSmall(db, orgId, ...padUuidSlots(variants), ...padUuidSlots(products))
    : await lineCatalog(db, orgId, variants, products);
  return catalogOf(lines, row);
}

/** The variants and products a catalog read of `lines` asks for ($2 and $3 of CATALOG_CTES). */
export function catalogKeys(lines: ImageLine[]) {
  return {
    variants: [...new Set(lines.flatMap((l) => l.variantId ? [l.variantId] : []))],
    products: [...new Set(lines.flatMap((l) => l.productId ? [l.productId] : []))],
  };
}

/**
 * The catalog ids and thumbnails of `lines` from a catalog read's answer (null: no line names a variant). A variant's legacy entry falls back to its
 * current product's first image, which the read finds whichever products the lines name, so a read made with the lines' products answers the
 * legacy ids a read made without them does.
 */
export function catalogOf(lines: ImageLine[], row: Catalog | null) {
  const legacy: LegacyIds = new Map();
  const images = new Map<string, Thumbnail>();
  if (!row) return { legacy, images };
  const first = new Map(row.images.map(({ productId, url, alt }) => [productId, { url, alt }]));
  const own = new Map<string, Thumbnail>();
  for (const { id, productId, image, ...entry } of row.items) {
    if (image) own.set(id, image);
    legacy.set(id, { ...entry, image: image?.url ?? first.get(productId)?.url ?? null });
  }
  for (const { variantId, productId } of lines) {
    if (!variantId) continue;
    const image = own.get(variantId) ?? (productId ? first.get(productId) : undefined);
    if (image) images.set(variantId, image);
  }
  return { legacy, images };
}

export async function legacyIds(db: Db, orgId: string, variantIds: string[]): Promise<LegacyIds> {
  return (await checkoutCatalog(db, orgId, variantIds.map((variantId) => ({ variantId, productId: null })))).legacy;
}

/** The order's customer for checkout_completed: their legacy id, and whether no order of theirs came before this one. Null for a guest. */
export async function analyticsCustomer(db: Db, order: { orgId: string; customerId: string | null; legacyId: bigint }): Promise<{ legacyId: bigint; isFirstOrder: boolean } | null> {
  if (!order.customerId) return null;
  // One read: the customer, and whether an order of theirs came before this one.
  const earlier = db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.orgId, order.orgId), eq(orders.customerId, customers.id), lt(orders.legacyId, order.legacyId))).limit(1);
  const [customer] = await db.select({ legacyId: customers.legacyId, earlier: sql<boolean>`exists ${earlier}` }).from(customers)
    .where(and(eq(customers.orgId, order.orgId), eq(customers.id, order.customerId)));
  if (!customer) return null;
  return { legacyId: customer.legacyId, isFirstOrder: !customer.earlier };
}

type Discount = { code: string; kind: "percentage" | "fixed_amount" | "buy_x_get_y" | "free_shipping"; percentOff: string | null; amountMinor: bigint };
const discountApplication = (d: Discount, currency: string): DiscountApplication => ({
  title: d.code, type: "DISCOUNT_CODE", allocationMethod: "ACROSS", targetSelection: "ALL", targetType: "LINE_ITEM",
  value: d.kind === "percentage" && d.percentOff ? { percentage: Number(d.percentOff) } : { amount: price(d.amountMinor, currency).amount, currencyCode: currency },
});

/** The line's price after its discounts: unit price times quantity, less what the discounts took. */
const finalLineMinor = (unitMinor: bigint, quantity: number, discountMinor: bigint) => subtractMinor(multiplyMinor(unitMinor, numberAsMinor(quantity)), discountMinor);

const productOf = (entry: CatalogEntry | undefined, fallbackId: string, title: string) => ({
  id: entry?.product ?? fallbackId, title, url: entry ? `/products/${entry.handle}` : "", type: entry?.productType ?? "", vendor: entry?.vendor ?? "",
});

const fromDelivery = (a: DeliveryAddress | null | undefined): AnalyticsAddress | null => a ? {
  firstName: a.firstName ?? null, lastName: a.lastName ?? null, address1: a.address1 ?? null, address2: a.address2 ?? null, city: a.city ?? null,
  province: null, provinceCode: a.provinceCode ?? null, zip: a.zip ?? null, country: null, countryCode: a.countryCode, phone: a.phone ?? null,
} : null;
const fromMailing = (a: MailingAddress | null | undefined): AnalyticsAddress | null => a ? {
  firstName: a.firstName, lastName: a.lastName, address1: a.address1, address2: a.address2, city: a.city,
  province: a.province, provinceCode: a.provinceCode, zip: a.zip, country: a.country, countryCode: a.countryCode, phone: a.phone,
} : null;

export function checkoutAnalytics(c: Created, legacy: LegacyIds): AnalyticsCheckout {
  const money = (minor: bigint | string) => price(minor, c.currency);
  const byCode = new Map<string, Discount>();
  for (const line of c.lines) {
    for (const a of line.allocations) {
      byCode.set(a.code, { code: a.code, kind: a.kind, percentOff: a.percentOff, amountMinor: sumMinor([byCode.get(a.code)?.amountMinor ?? 0n, BigInt(a.amountMinor)]) });
    }
  }
  return {
    token: c.checkoutId,
    currencyCode: c.currency,
    subtotalPrice: money(c.subtotalMinor),
    shippingLine: { price: money(c.shippingMinor) },
    totalTax: money(0n),
    totalPrice: money(c.totalMinor),
    discountsAmount: money(c.discountMinor),
    discountApplications: [...byCode.values()].map((d) => discountApplication(d, c.currency)),
    attributes: visibleLineAttributes(c.attributes).map(({ key, value }) => ({ key, value })),
    lineItems: c.lines.map((l) => {
      const entry = legacy.get(l.variantId);
      return {
        id: l.lineId, quantity: l.quantity, title: l.productTitle,
        finalLinePrice: money(finalLineMinor(BigInt(l.unitMinor), l.quantity, BigInt(l.discountMinor))),
        discountAllocations: l.allocations.map((a) => ({ amount: money(a.amountMinor), discountApplication: discountApplication(byCode.get(a.code)!, c.currency) })),
        properties: visibleLineAttributes(l.attributes).map(({ key, value }) => ({ key, value })),
        variant: {
          id: entry?.variant ?? l.variantId, title: l.variantTitle, sku: l.sku, price: money(l.unitMinor), image: entry?.image ? { src: entry.image } : null,
          product: productOf(entry, l.productId, l.productTitle),
        },
      };
    }),
    shippingAddress: fromDelivery(c.deliveryAddress),
  };
}

export type OrderForAnalytics = {
  checkoutExperiments?: Record<string, string>;
  legacyId: bigint; checkoutId: string | null; currency: string;
  subtotalMinor: bigint; discountMinor: bigint; shippingMinor: bigint; taxMinor: bigint; totalMinor: bigint;
  phone: string | null; attributes: Attribute[]; shippingAddress: MailingAddress | null; billingAddress: MailingAddress | null;
  lines: { id: string; variantId: string | null; productId: string | null; productTitle: string; variantTitle: string; sku: string | null; quantity: number; unitPriceMinor: bigint; discountMinor: bigint; attributes: Attribute[] }[];
  discounts: Discount[];
};

/**
 * An order keeps each line's discount as one total, not by code: a line's allocation names the order's discount when it has exactly one, and a
 * line of an order with several discounts lists none (which code took what is not stored).
 */
export function orderAnalytics(o: OrderForAnalytics, legacy: LegacyIds, customer: { legacyId: bigint; isFirstOrder: boolean } | null): AnalyticsCheckout {
  const money = (minor: bigint) => price(minor, o.currency);
  const applications = o.discounts.map((d) => discountApplication(d, o.currency));
  return {
    ...(o.checkoutExperiments && Object.keys(o.checkoutExperiments).length ? { checkout_experiments: o.checkoutExperiments } : {}),
    token: o.checkoutId ?? `order-${o.legacyId}`, // a draft order has no checkout: its analytics token is the order's
    currencyCode: o.currency,
    subtotalPrice: money(o.subtotalMinor),
    shippingLine: { price: money(o.shippingMinor) },
    totalTax: money(o.taxMinor),
    totalPrice: money(o.totalMinor),
    discountsAmount: money(o.discountMinor),
    discountApplications: applications,
    attributes: visibleLineAttributes(o.attributes).map(({ key, value }) => ({ key, value })),
    lineItems: o.lines.map((l) => {
      const entry = l.variantId ? legacy.get(l.variantId) : undefined;
      return {
        id: l.id, quantity: l.quantity, title: l.productTitle,
        finalLinePrice: money(finalLineMinor(l.unitPriceMinor, l.quantity, l.discountMinor)),
        discountAllocations: l.discountMinor && applications.length === 1 ? [{ amount: money(l.discountMinor), discountApplication: applications[0] }] : [],
        properties: visibleLineAttributes(l.attributes).map(({ key, value }) => ({ key, value })),
        variant: {
          id: entry?.variant ?? l.variantId ?? "", title: l.variantTitle, sku: l.sku, price: money(l.unitPriceMinor), image: entry?.image ? { src: entry.image } : null,
          product: productOf(entry, l.productId ?? "", l.productTitle),
        },
      };
    }),
    order: { id: o.legacyId.toString(), customer: customer && { id: customer.legacyId.toString(), isFirstOrder: customer.isFirstOrder } },
    shippingAddress: fromMailing(o.shippingAddress),
    billingAddress: fromMailing(o.billingAddress),
    phone: o.phone,
  };
}
