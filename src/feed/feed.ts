// The product feed: the catalogue as a file Google Merchant Center, Meta Commerce Manager, or an ACP agent fetches.
// One row per variant for Google/Meta/ACP CSV, or ACP 2026-04-17 `schema.feed.json` products with variants (JSON/JSONL).
//
//   Google: id, title, description, link, image_link, availability (in_stock | out_of_stock), price ("12.34 CAD"), sale_price, brand, gtin, mpn,
//           condition, item_group_id, product_type, shipping_weight.
//   Meta:   the same ids and prices; availability is "in stock" | "out of stock" (with spaces).
//   TikTok: sku_id, title, description, availability ("in stock" | "out of stock"), condition, price, sale_price, link, image_link, brand, gtin, mpn, item_group_id, product_type.
//   Pinterest: Meta's columns without spaces in the header names that differ (id, link, image_link, price, availability ...), plus product_type.
//   Each feed lists only the products published on its channel (src/channels/visibility.ts); a disabled channel lists none.
//   ACP:    JSON/JSONL follows ACP 2026-04-17 `schema.feed.json` (Product -> Variant[], minor-unit integer prices, UPPERCASE currency,
//           availability `{ available, status }` with no exact stock counts); CSV follows the flat OpenAI/ACP Commerce feed without `inventory_quantity`.
//
// What is listed: the products the storefront shows (active, and past any publish time) that are not gift cards, each variant once. `price` is the list price and `sale_price` the current price when the
// variant has a compare-at price above it (Google and Meta read "price" as the original and "sale_price" as what the shopper pays).
import { eq, sql } from "drizzle-orm";
import { visible } from "../catalog/port.ts";
import { excludedFromChannel } from "../channels/visibility.ts";
import { loadShopLinks } from "../checkout/agent.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";
import { fixedDecimal } from "../format.ts";
import type { Db } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { PRODUCT_STILL_URL, stillUrl } from "../catalog/media-view.ts";

export type Platform = "google" | "meta" | "acp" | "tiktok" | "pinterest";
export const PLATFORMS: readonly Platform[] = ["google", "meta", "tiktok", "pinterest", "acp"];
export type FeedRow = Record<string, string>;

type Raw = {
  variant_legacy: string; product_legacy: string; handle: string; product_title: string; variant_title: string; description: string; description_html: string; vendor: string; product_type: string;
  sku: string | null; barcode: string | null; price: string; compare_at: string | null; currency: string; weight: number | null; image: string | null; sellable: string;
  tracked: boolean; policy: string; options: number; option_pairs: { name: string; value: string }[] | null;
};

export type FeedOptions = { storefrontUrl: string; platform: Platform };

const money = (minor: string, currency: string) => `${fixedDecimal(minor, currency)} ${currency}`;
const clean = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 5000);
const LIMITED_STOCK_THRESHOLD = 5;

export type AcpFeedProduct = {
  id: string;
  title: string;
  description: { plain: string; html?: string };
  url: string;
  media?: { type: "image"; url: string }[];
  variants: {
    id: string;
    title: string;
    url: string;
    barcodes?: { type: string; value: string }[];
    price: { amount: number; currency: string };
    list_price?: { amount: number; currency: string };
    availability: { available: boolean; status: "in_stock" | "limited_stock" | "out_of_stock" };
    categories?: { value: string }[];
    condition: string[];
    variant_options?: { name: string; value: string }[];
    media?: { type: "image"; url: string }[];
    seller: { name: string; links?: { type: string; url: string; title?: string }[] };
  }[];
};

async function queryRawFeed(db: Db, orgId: string, platform: Platform): Promise<Raw[]> {
  const { rows } = await db.execute<Raw>(sql`
    select v.legacy_id::text as variant_legacy, p.legacy_id::text as product_legacy, p.handle, p.title as product_title, v.title as variant_title,
      p.description, p.description_html, p.vendor, p.product_type, v.sku, v.barcode, v.price_minor::text as price, v.compare_at_minor::text as compare_at, v.currency::text as currency,
      v.weight_grams as weight,
      coalesce((select ${stillUrl(sql`m`)} from base.cm__media m where m.org_id = v.org_id and m.id = v.media_id), ${PRODUCT_STILL_URL}) as image,
      coalesce((select sum(greatest(l.on_hand - l.committed - l.reserved, 0)) from base.cm__inventory_levels l where l.org_id = v.org_id and l.variant_id = v.id), 0)::text as sellable,
      v.inventory_tracked as tracked, v.inventory_policy as policy,
      (select count(*)::int from base.cm__variants x where x.org_id = p.org_id and x.product_id = p.id) as options,
      (select coalesce(jsonb_agg(jsonb_build_object('name', po.name, 'value', pov.name) order by po.position), '[]'::jsonb)
         from base.cm__variant_option_values vov
         join base.cm__product_options po on po.org_id = vov.org_id and po.id = vov.option_id
         join base.cm__product_option_values pov on pov.org_id = vov.org_id and pov.id = vov.option_value_id
         where vov.org_id = v.org_id and vov.variant_id = v.id) as option_pairs
    from base.cm__products p join base.cm__variants v on v.org_id = p.org_id and v.product_id = p.id
    where p.org_id = ${orgId} and ${visible({ status: sql.raw("p.status") as never, publishedAt: sql.raw("p.published_at") as never })} and not p.is_gift_card
      and not ${excludedFromChannel(platform, { orgId: sql.raw("p.org_id") as never, id: sql.raw("p.id") as never }, true)}
    order by p.legacy_id, v.position, v.legacy_id`);
  return rows;
}

const ACP_LINK_TYPES = { privacy: "privacy_policy", terms_of_service: "terms_of_use", refund: "return_policy", shipping: "shipping_policy" } as const;

/** ACP 2026-04-17 `schema.feed.json` products, grouped by product with variant availability bands and no stock numbers. */
export async function acpFeedProducts(db: Db, orgId: string, storefrontUrl: string): Promise<{ metadata: { id: string; target_country: string; updated_at: string }; products: AcpFeedProduct[] }> {
  const [rows, [shop], links] = await Promise.all([
    queryRawFeed(db, orgId, "acp"),
    db.select({ name: shops.name, country: shops.country }).from(shops).where(eq(shops.orgId, orgId)),
    loadShopLinks(db, orgId, storefrontUrl),
  ]);
  const base = storefrontUrl.replace(/\/+$/, "");
  const sellerName = shop?.name ?? "Archway Store";
  const sellerLinks = links.map((l) => ({ type: ACP_LINK_TYPES[l.kind], url: l.url, title: l.title }));
  const grouped = new Map<string, AcpFeedProduct>();

  for (const r of rows) {
    const qty = Number(r.sellable);
    const unlimited = !r.tracked || r.policy === "continue";
    const available = unlimited || qty > 0;
    const status: "in_stock" | "limited_stock" | "out_of_stock" = !available ? "out_of_stock" : !unlimited && qty <= LIMITED_STOCK_THRESHOLD ? "limited_stock" : "in_stock";
    const priceMinor = Number(r.price);
    const compareAtMinor = r.compare_at !== null ? Number(r.compare_at) : null;
    const onSale = compareAtMinor !== null && compareAtMinor > priceMinor;
    const productId = `gid://shopify/Product/${r.product_legacy}`;
    const variantId = `gid://shopify/ProductVariant/${r.variant_legacy}`;
    const productUrl = `${base}/products/${r.handle}`;
    const variantUrl = `${productUrl}?variant=${r.variant_legacy}`;
    const title = r.options > 1 && r.variant_title && r.variant_title !== "Default Title" ? `${r.product_title} - ${r.variant_title}` : r.product_title;

    let prod = grouped.get(productId);
    if (!prod) {
      prod = {
        id: productId,
        title: r.product_title.slice(0, 150),
        description: { plain: clean(r.description) || r.product_title, ...(r.description_html ? { html: r.description_html } : {}) },
        url: productUrl,
        ...(r.image ? { media: [{ type: "image", url: r.image }] } : {}),
        variants: [],
      };
      grouped.set(productId, prod);
    }
    const opts = Array.isArray(r.option_pairs) ? r.option_pairs.filter((o) => o && o.name && o.value) : [];
    prod.variants.push({
      id: variantId,
      title: title.slice(0, 150),
      url: variantUrl,
      ...(r.barcode ? { barcodes: [{ type: "gtin", value: r.barcode }] } : {}),
      price: { amount: priceMinor, currency: r.currency.toUpperCase() },
      ...(onSale ? { list_price: { amount: compareAtMinor!, currency: r.currency.toUpperCase() } } : {}),
      availability: { available, status },
      ...(r.product_type ? { categories: [{ value: r.product_type }] } : {}),
      condition: ["new"],
      ...(opts.length ? { variant_options: opts } : {}),
      ...(r.image ? { media: [{ type: "image", url: r.image }] } : {}),
      seller: { name: sellerName, links: sellerLinks },
    });
  }
  return {
    metadata: { id: orgId, target_country: (shop?.country ?? "CA").toUpperCase(), updated_at: new Date().toISOString() },
    products: [...grouped.values()],
  };
}

export const toAcpJsonl = (products: AcpFeedProduct[]): string =>
  products.length ? products.map((p) => JSON.stringify(p)).join("\n") + "\n" : "";

/** The feed's rows for a shop, in variant order (Google, Meta, or flat ACP/OpenAI CSV). */
export async function feedRows(db: Db, orgId: string, opts: FeedOptions): Promise<FeedRow[]> {
  const [rows, [shop]] = await Promise.all([
    queryRawFeed(db, orgId, opts.platform),
    opts.platform === "acp" ? db.select({ name: shops.name, country: shops.country }).from(shops).where(eq(shops.orgId, orgId)) : Promise.resolve([]),
  ]);
  const base = opts.storefrontUrl.replace(/\/+$/, "");
  const sellerName = shop?.name ?? "Archway Store";
  const storeCountry = (shop?.country ?? "CA").toUpperCase();
  return rows.map((r) => {
    const quantity = Number(r.sellable);
    const inStock = !r.tracked || r.policy === "continue" || quantity > 0;
    const onSale = r.compare_at !== null && BigInt(r.compare_at) > BigInt(r.price);
    const title = r.options > 1 && r.variant_title && r.variant_title !== "Default Title" ? `${r.product_title} - ${r.variant_title}` : r.product_title;
    if (opts.platform === "acp") {
      // Flat OpenAI/ACP Commerce feed format; omits optional `inventory_quantity` so stock numbers are never exposed.
      const link = `${base}/products/${r.handle}?variant=${r.variant_legacy}`;
      return {
        item_id: `gid://shopify/ProductVariant/${r.variant_legacy}`,
        id: r.sku || r.variant_legacy,
        title: title.slice(0, 150),
        description: clean(r.description) || r.product_title,
        url: link,
        image_url: r.image ?? "",
        availability: inStock ? "in_stock" : "out_of_stock",
        condition: "new",
        price: money(onSale ? r.compare_at! : r.price, r.currency),
        sale_price: onSale ? money(r.price, r.currency) : "",
        brand: r.vendor,
        gtin: r.barcode ?? "",
        mpn: r.sku ?? "",
        group_id: r.product_legacy,
        listing_has_variations: r.options > 1 ? "true" : "false",
        product_type: r.product_type,
        seller_name: sellerName,
        seller_url: base,
        store_country: storeCountry,
        target_countries: storeCountry,
        enable_search: "true",
        // Checkout takes only the currencies the checkout engine prices exactly (start.ts); a product in any other is findable, not buyable here.
        enable_checkout: CHECKOUT_CURRENCIES.includes(r.currency.toUpperCase()) ? "true" : "false",
      };
    }
    if (opts.platform === "tiktok") {
      // TikTok Catalog columns. Availability is a band, never a quantity.
      return {
        sku_id: r.sku || r.variant_legacy, title: title.slice(0, 150), description: clean(r.description) || r.product_title,
        availability: inStock ? "in stock" : "out of stock", condition: "new", price: money(onSale ? r.compare_at! : r.price, r.currency),
        sale_price: onSale ? money(r.price, r.currency) : "", link: `${base}/products/${r.handle}?variant=${r.variant_legacy}`, image_link: r.image ?? "",
        brand: r.vendor, gtin: r.barcode ?? "", mpn: r.sku ?? "", item_group_id: r.product_legacy, product_type: r.product_type,
      };
    }
    if (opts.platform === "pinterest") {
      // Pinterest Catalog columns (the same id, price and availability vocabulary as Meta, plus product_type for the shopping category).
      return {
        id: r.sku || r.variant_legacy, title: title.slice(0, 150), description: clean(r.description) || r.product_title, link: `${base}/products/${r.handle}?variant=${r.variant_legacy}`,
        image_link: r.image ?? "", price: money(onSale ? r.compare_at! : r.price, r.currency), sale_price: onSale ? money(r.price, r.currency) : "",
        availability: inStock ? "in stock" : "out of stock", condition: "new", brand: r.vendor, gtin: r.barcode ?? "", mpn: r.sku ?? "",
        item_group_id: r.product_legacy, product_type: r.product_type,
      };
    }
    const row: FeedRow = {
      id: r.sku || r.variant_legacy, title: title.slice(0, 150), description: clean(r.description) || r.product_title,
      ...(opts.platform === "meta" ? { availability: inStock ? "in stock" : "out of stock", condition: "new" } : {}),
      link: `${base}/products/${r.handle}?variant=${r.variant_legacy}`, image_link: r.image ?? "",
      ...(opts.platform === "google" ? { availability: inStock ? "in_stock" : "out_of_stock", condition: "new" } : {}),
      price: money(onSale ? r.compare_at! : r.price, r.currency), sale_price: onSale ? money(r.price, r.currency) : "",
      brand: r.vendor, gtin: r.barcode ?? "", mpn: r.sku ?? "", item_group_id: r.product_legacy, product_type: r.product_type,
      ...(opts.platform === "google" ? { shipping_weight: r.weight ? `${r.weight} g` : "" } : {}),
    };
    return row;
  });
}

/** RFC 4180: a field with a comma, a quote or a line break is quoted, and a quote inside is doubled. A field that starts with = + - @ is prefixed so a spreadsheet does not run it. */
const field = (value: string) => {
  const safe = /^[=+\-@\t\r]/.test(value) && !/^-?\d+(\.\d+)?( [A-Z]{3})?$/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export function toCsv(rows: FeedRow[], platform: Platform): string {
  const empty = platform === "google" ? EMPTY_GOOGLE : platform === "meta" ? EMPTY_META : platform === "tiktok" ? EMPTY_TIKTOK : platform === "pinterest" ? EMPTY_PINTEREST : EMPTY_ACP;
  const columns = Object.keys(rows[0] ?? empty);
  return [columns.join(","), ...rows.map((r) => columns.map((c) => field(r[c] ?? "")).join(","))].join("\r\n") + "\r\n";
}
const EMPTY_GOOGLE = { id: "", title: "", description: "", link: "", image_link: "", availability: "", condition: "", price: "", sale_price: "", brand: "", gtin: "", mpn: "", item_group_id: "", product_type: "", shipping_weight: "" };
const EMPTY_META = { id: "", title: "", description: "", availability: "", condition: "", link: "", image_link: "", price: "", sale_price: "", brand: "", gtin: "", mpn: "", item_group_id: "", product_type: "" };
const EMPTY_TIKTOK = { sku_id: "", title: "", description: "", availability: "", condition: "", price: "", sale_price: "", link: "", image_link: "", brand: "", gtin: "", mpn: "", item_group_id: "", product_type: "" };
const EMPTY_PINTEREST = { id: "", title: "", description: "", link: "", image_link: "", price: "", sale_price: "", availability: "", condition: "", brand: "", gtin: "", mpn: "", item_group_id: "", product_type: "" };
const EMPTY_ACP = { item_id: "", id: "", title: "", description: "", url: "", image_url: "", availability: "", condition: "", price: "", sale_price: "", brand: "", gtin: "", mpn: "", group_id: "", listing_has_variations: "", product_type: "", seller_name: "", seller_url: "", store_country: "", target_countries: "", enable_search: "", enable_checkout: "" };

export const toJson = (rows: FeedRow[]) => JSON.stringify({ items: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== ""))) });
