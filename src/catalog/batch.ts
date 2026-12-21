import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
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
        where c.org_id = $1 and c.id in (select "categoryId" from selected)
      union all
      select chain.leaf, c.id, c.name, c.parent_id, chain.depth + 1 from chain
        join base.cm__taxonomy_categories c on c.org_id = $1 and c.id = chain.parent_id
    ), options as (
      select id, legacy_id::text as "legacyId", product_id as "productId", name, position
      from base.cm__product_options where org_id = $1 and product_id = any(array(select id from selected))
    ), option_values as (
      select id, legacy_id::text as "legacyId", option_id as "optionId", name, position,
        swatch_color as "swatchColor", swatch_media_id as "swatchMediaId"
      from base.cm__product_option_values where org_id = $1 and option_id = any(array(select id from options))
    ), choices as (
      select variant_id as "variantId", option_id as "optionId", option_value_id as "optionValueId"
      from base.cm__variant_option_values where org_id = $1 and option_id = any(array(select id from options))
    ), variants as (
      select x.listing_id, v.id, v.legacy_id::text, v.product_id as owner_id, v.title, v.sku, v.barcode, v.position, v.price_minor::text, v.compare_at_minor::text, v.currency, v.media_id,
             v.taxable, v.requires_shipping, v.weight_grams, ${availableWith(sql`s.n`)} as available,
             case when v.inventory_tracked then greatest(s.n, 0)::text end as sellable, v.inventory_policy,
             coalesce((select jsonb_agg(jsonb_build_object('variantId', bc.component_variant_id, 'quantity', bc.quantity) order by bc.position, bc.component_variant_id)
               from base.cm__bundle_components bc where bc.org_id = v.org_id and bc.bundle_variant_id = v.id), '[]'::jsonb) as components,
             coalesce((select jsonb_agg(bc.bundle_variant_id order by bc.bundle_variant_id)
               from base.cm__bundle_components bc where bc.org_id = v.org_id and bc.component_variant_id = v.id), '[]'::jsonb) as grouped_by
      from (
        select v2.id as variant_id, v2.product_id as listing_id from base.cm__variants v2 where v2.org_id = $1 and v2.product_id = any(array(select id from selected))
        union
        select v2.id, child.combined_listing_parent_id from base.cm__variants v2
          join base.cm__products child on child.org_id = v2.org_id and child.id = v2.product_id
          where v2.org_id = $1 and child.combined_listing_parent_id = any(array(select id from selected))
      ) x
      join base.cm__variants v on v.org_id = $1 and v.id = x.variant_id
      cross join lateral (select ${VARIANT_SELLABLE} as n) s
    ), media as (
      select id, legacy_id::text as "legacyId", image_legacy_id::text as "imageLegacyId", product_id as "productId",
        position, kind, url, alt, width, height, mime_type as "mimeType",
        preview_url as "previewUrl", preview_width as "previewWidth", preview_height as "previewHeight", sources
      from base.cm__media where org_id = $1 and (
        product_id = any(array(select id from selected)) or
        id = any(array(select "swatchMediaId" from option_values union select media_id from variants))
      )
    )
    select
      case when $3::boolean then ${packedMarkets} end as markets,
      coalesce((select json_agg(s) from selected s), '[]') as products,
      coalesce((select json_agg(c order by leaf, depth) from chain c), '[]') as categories,
      coalesce((select json_agg(m order by position, "legacyId"::bigint) from media m), '[]') as media,
      coalesce((select json_agg(o order by position) from options o), '[]') as options,
      coalesce((select json_agg(v order by position) from option_values v), '[]') as values,
      coalesce((select json_agg(c) from choices c), '[]') as choices,
      coalesce((select json_agg(v order by v.listing_id, v.position, owner.legacy_id, v.legacy_id::bigint)
        from variants v join base.cm__products owner on owner.org_id = $1 and owner.id = v.owner_id), '[]') as variants`);
}
