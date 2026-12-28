import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { visibleOnlineProduct } from "../channels/visibility.ts";
import { products } from "../db/schema.ts";
import { prepared } from "../db/prepared.ts";
import { packedMarkets, type PackedMarkets } from "../markets/store.ts";
import type { Media, Option, OptionValue, Product } from "./port.ts";

type ProductRow = Omit<Product, "variants" | "options" | "media" | "extraMedia" | "category" | "publishedAt" | "createdAt" | "updatedAt"> & {
  categoryId: string | null; publishedAt: string | null; createdAt: string; updatedAt: string;
};
type VariantRow = {
  listing_id: string; id: string; legacy_id: string; owner_id: string; title: string; sku: string | null; barcode: string | null;
  position: number; price_minor: string; compare_at_minor: string | null; currency: string; media_id: string | null;
  taxable: boolean; requires_shipping: boolean; weight_grams: number | null; available: boolean;
  sellable: string | null; inventory_policy: string;
  components: { variantId: string; quantity: number }[]; grouped_by: string[];
};
export type ProductBatch = {
  markets: PackedMarkets | null;
  products: ProductRow[];
  categories: { leaf: string; id: string; name: string; depth: number }[];
  media: (Media & { productId: string | null })[];
  options: (Omit<Option, "values"> & { productId: string })[];
  values: (OptionValue & { optionId: string })[];
  choices: { variantId: string; optionId: string; optionValueId: string }[];
  variants: VariantRow[];
};

/**
 * base.cm__variant_sellable(v.org_id, v.id) (db/0093_locations.sql, no cart) for the variant `v`, written out so the planner sees it: on hand less
 * committed and reserved, summed over the active locations that fulfil online orders. A bundle keeps the function (the minimum over its components).
 * The function is not inlined (its body has subqueries), so each call ran an executor of its own, per variant. facets.ts sums the same stock for
 * all the matched variants at once.
 */
export const VARIANT_SELLABLE = sql`(case
  when exists (select 1 from base.cm__bundle_components bc where bc.org_id = v.org_id and bc.bundle_variant_id = v.id) then base.cm__variant_sellable(v.org_id, v.id)
  else (select coalesce(sum(i.on_hand::bigint - i.committed - i.reserved), 0)::bigint
    from base.cm__inventory_levels i join base.cm__locations loc on loc.org_id = i.org_id and loc.id = i.location_id and loc.active and loc.fulfills_online_orders
    where i.org_id = v.org_id and i.variant_id = v.id) end)`;
/** Can be bought now. Both the product card and the filters must use this test. */
export const availableWith = (sellable: SQL) => sql`(v.inventory_policy = 'continue' or not v.inventory_tracked or ${sellable} > 0)`;
export const VARIANT_AVAILABLE = availableWith(VARIANT_SELLABLE);
/**
 * Same as VARIANT_SELLABLE with the shop id bound as a constant, so Postgres hoists the shop's active online locations to a one-time
 * InitPlan instead of scanning cm__locations per variant, and probes cm__inventory_levels_pkey once per variant on (org_id, variant_id).
 */
export const variantSellable = (orgId: string) => sql`(case
  when exists (select 1 from base.cm__bundle_components bc where bc.org_id = ${orgId} and bc.bundle_variant_id = v.id) then base.cm__variant_sellable(${orgId}, v.id)
  else (select coalesce(sum(i.on_hand::bigint - i.committed - i.reserved)
    filter (where i.location_id = any(array(select loc.id from base.cm__locations loc where loc.org_id = ${orgId} and loc.active and loc.fulfills_online_orders))), 0)::bigint
    from base.cm__inventory_levels i
    where i.org_id = ${orgId} and i.variant_id = v.id) end)`;
export const variantAvailable = (orgId: string) => availableWith(variantSellable(orgId));

/**
 * A page of products and their related rows in one snapshot. Each aggregate is independent
 * to avoid multiplying options by media and variants. Bigint ids and money travel as text.
 */
export function productBatch<Keys extends string | string[]>(name: string, match: SQL) {
  return prepared<[orgId: string, keys: Keys, includeMarkets: boolean], ProductBatch>(name, sql`
    with recursive selected as materialized (
      select p.id, p.legacy_id::text as "legacyId", p.handle, p.title, p.description, p.description_html as "descriptionHtml",
        p.vendor, p.product_type as "productType", p.tags, p.is_gift_card as "isGiftCard", p.category_id as "categoryId",
        p.seo_title as "seoTitle", p.seo_description as "seoDescription", p.published_at as "publishedAt",
        p.created_at as "createdAt", p.updated_at as "updatedAt", p.combined_listing_parent_id as "combinedListingParentId"
      from base.cm__products p where p.org_id = $1 and ${match}
    ), chain as (
      select c.id as leaf, c.id, c.name, c.parent_id, 0 as depth from base.cm__taxonomy_categories c
        where c.org_id = $1 and c.id = any(array(select "categoryId" from selected where "categoryId" is not null))
      union all
      select chain.leaf, c.id, c.name, c.parent_id, chain.depth + 1 from chain
        join base.cm__taxonomy_categories c on c.org_id = $1 and c.id = chain.parent_id
    ), options as materialized (
      select id, legacy_id::text as "legacyId", product_id as "productId", name, position
      from base.cm__product_options where org_id = $1 and product_id = any(array(select id from selected))
    ), option_values as materialized (
      select id, legacy_id::text as "legacyId", option_id as "optionId", name, position,
        swatch_color as "swatchColor", swatch_media_id as "swatchMediaId"
      from base.cm__product_option_values where org_id = $1 and option_id = any(array(select id from options))
    ), choices as (
      -- Every variant option value references cm__product_option_values (org_id, option_id, id),
      -- so constraining option_value_id preserves the exact row set while driving cm__variant_option_values_value_ix.
      select variant_id as "variantId", option_id as "optionId", option_value_id as "optionValueId"
      from base.cm__variant_option_values
      where org_id = $1
        and option_value_id = any(array(select id from option_values))
        and option_id = any(array(select id from options))
    ), raw_variants as materialized (
      select v.product_id as listing_id, v.id, v.legacy_id, v.product_id as owner_id, s."legacyId"::bigint as owner_legacy_id,
             v.title, v.sku, v.barcode, v.position, v.price_minor, v.compare_at_minor, v.currency, v.media_id,
             v.taxable, v.requires_shipping, v.weight_grams, v.inventory_tracked, v.inventory_policy
      from base.cm__variants v
      join selected s on s.id = v.product_id
      where v.org_id = $1 and v.product_id = any(array(select id from selected))
      union all
      select child.combined_listing_parent_id as listing_id, v.id, v.legacy_id, v.product_id as owner_id, child.legacy_id as owner_legacy_id,
             v.title, v.sku, v.barcode, v.position, v.price_minor, v.compare_at_minor, v.currency, v.media_id,
             v.taxable, v.requires_shipping, v.weight_grams, v.inventory_tracked, v.inventory_policy
      from base.cm__products child
      join base.cm__variants v on v.org_id = $1 and v.product_id = child.id
      where child.org_id = $1
        and child.combined_listing_parent_id is not null
        and ${visibleOnlineProduct(alias(products, "child"))}
        and child.combined_listing_parent_id = any(array(select id from selected))
    ), active_locs as materialized (
      select id from base.cm__locations where org_id = $1 and active and fulfills_online_orders
    ), variant_stock as materialized (
      select i.variant_id, sum(i.on_hand::bigint - i.committed - i.reserved)::bigint as sellable
      from base.cm__inventory_levels i
      where i.org_id = $1
        and i.variant_id = any(array(select id from raw_variants))
        and i.location_id = any(array(select id from active_locs))
      group by i.variant_id
    ), bundle_comps as materialized (
      select bc.bundle_variant_id as variant_id,
             jsonb_agg(jsonb_build_object('variantId', bc.component_variant_id, 'quantity', bc.quantity) order by bc.position, bc.component_variant_id) as components
      from base.cm__bundle_components bc
      where bc.org_id = $1 and bc.bundle_variant_id = any(array(select id from raw_variants))
      group by bc.bundle_variant_id
    ), bundle_groups as materialized (
      select bc.component_variant_id as variant_id,
             jsonb_agg(bc.bundle_variant_id order by bc.bundle_variant_id) as grouped_by
      from base.cm__bundle_components bc
      where bc.org_id = $1 and bc.component_variant_id = any(array(select id from raw_variants))
      group by bc.component_variant_id
    ), variants as (
      select v.listing_id, v.id, v.legacy_id::text, v.owner_id, v.title, v.sku, v.barcode, v.position,
             v.price_minor::text, v.compare_at_minor::text, v.currency, v.media_id,
             v.taxable, v.requires_shipping, v.weight_grams, ${availableWith(sql`s.n`)} as available,
             case when v.inventory_tracked then greatest(s.n, 0)::text end as sellable, v.inventory_policy,
             coalesce(bc.components, '[]'::jsonb) as components,
             coalesce(bg.grouped_by, '[]'::jsonb) as grouped_by
      from raw_variants v
      left join bundle_comps bc on bc.variant_id = v.id
      left join bundle_groups bg on bg.variant_id = v.id
      left join variant_stock vs on vs.variant_id = v.id
      cross join lateral (select case
        when bc.variant_id is not null then base.cm__variant_sellable($1, v.id)
        else coalesce(vs.sellable, 0)::bigint
      end as n) s
    ), product_media as materialized (
      select id, legacy_id::text as "legacyId", image_legacy_id::text as "imageLegacyId", product_id as "productId",
        position, kind, url, alt, width, height, mime_type as "mimeType",
        preview_url as "previewUrl", preview_width as "previewWidth", preview_height as "previewHeight", sources
      from base.cm__media where org_id = $1 and product_id = any(array(select id from selected))
    ), extra_media_ids as (
      select id from (
        select "swatchMediaId" as id from option_values where "swatchMediaId" is not null
        union
        select media_id as id from raw_variants where media_id is not null
      ) refs
      where not exists (select 1 from product_media pm where pm.id = refs.id)
    ), media as (
      select * from product_media
      union all
      select id, legacy_id::text as "legacyId", image_legacy_id::text as "imageLegacyId", product_id as "productId",
        position, kind, url, alt, width, height, mime_type as "mimeType",
        preview_url as "previewUrl", preview_width as "previewWidth", preview_height as "previewHeight", sources
      from base.cm__media where org_id = $1 and id = any(array(select id from extra_media_ids))
    )
    select
      case when $3::boolean then ${packedMarkets} end as markets,
      coalesce((select json_agg(s) from selected s), '[]') as products,
      coalesce((select json_agg(c order by leaf, depth) from chain c), '[]') as categories,
      coalesce((select json_agg(m order by position, "legacyId"::bigint) from media m), '[]') as media,
      coalesce((select json_agg(o order by position) from options o), '[]') as options,
      coalesce((select json_agg(v order by position) from option_values v), '[]') as values,
      coalesce((select json_agg(c) from choices c), '[]') as choices,
      coalesce((select json_agg(v order by v.listing_id, v.position, rv.owner_legacy_id, v.legacy_id::bigint)
        from variants v join raw_variants rv on rv.id = v.id and rv.listing_id = v.listing_id), '[]') as variants`);
}
