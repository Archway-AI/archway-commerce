// Filter lists with counts for Storefront `products.filters` and `search.productFilters`, in Shopify's shape.
//
// The merchant picks the filters in cm__filter_settings (key, position, label, enabled); a shop with no rows shows Availability and Price, as
// Shopify does for a store that never set filters (captured: conformance/events fixtures; mock.shop shows none). Counts follow Shopify's disjunctive faceting: a value's count is the number of products that match every OTHER active
// filter plus that value, so choosing "Red" does not make "Blue" read 0. Values of one group are alternatives, groups are all required (the
// same rules as the product list, because both come from filterGroups in port.ts).
//
// Cost: one statement per enabled filter, run in parallel, plus one for the settings; availability and price share one statement when both are enabled. The number of products does not change it.
import { and, asc, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { decimal, gid } from "../format.ts";
import { exponentsOf, marketUnitPrice } from "../markets/convert.ts";
import type { Presentment } from "../markets/store.ts";
import { maxMinor } from "../money/money.ts";
import { LISTED_VARIANT, filterGroups, marketPriceCondition, priceBound, priceRange, searchConditions, visible, visibleListingChild, p } from "./port.ts";
import type { ProductListQuery } from "./port.ts";

export type FilterSetting = { key: string; label: string | null; position: number };
export type FilterValueNode = { id: string; label: string; count: number; input: string; swatch?: { color: string | null; image: object | null } | null };
export type FilterNode = { id: string; label: string; type: "LIST" | "PRICE_RANGE"; presentation: "TEXT" | "SWATCH" | null; values: FilterValueNode[] };

/** What a shop that never set filters shows, as on Shopify. */
const DEFAULT_FILTERS: FilterSetting[] = [{ key: "availability", label: null, position: 0 }, { key: "price", label: null, position: 1 }];

/** The enabled filters, in the merchant's order. A shop with no settings at all has the two defaults; one that turned every filter off has none. */
export async function readFilterSettings(db: Queryable, orgId: string): Promise<FilterSetting[]> {
  const t = cm.filterSettings;
  const rows = await db.select({ key: t.key, label: t.label, position: t.position, enabled: t.enabled }).from(t)
    .where(eq(t.orgId, orgId)).orderBy(asc(t.position), asc(t.key));
  if (!rows.length) return DEFAULT_FILTERS;
  return rows.filter((r) => r.enabled).map(({ key, label, position }) => ({ key, label, position }));
}

/** Which setting keys exist, and the filter group each one counts in. */
export type ParsedKey =
  | { kind: "availability" | "price" | "product_type" | "vendor" | "tag" | "category" }
  | { kind: "option"; name: string }
  | { kind: "metafield" | "variant_metafield"; namespace: string; key: string };

export function parseFilterKey(key: string): ParsedKey | null {
  if (["availability", "price", "product_type", "vendor", "tag", "category"].includes(key)) return { kind: key as "availability" };
  const option = /^option:(.{1,255})$/.exec(key);
  if (option) return { kind: "option", name: option[1] };
  const meta = /^(metafield|variant_metafield):([A-Za-z0-9_-]{2,255})\.([A-Za-z0-9_-]{1,64})$/.exec(key);
  if (meta) return { kind: meta[1] as "metafield", namespace: meta[2], key: meta[3] };
  return null;
}

/** The label a filter has when the merchant set none. */
export function defaultLabel(parsed: ParsedKey): string {
  switch (parsed.kind) {
    case "availability": return "Availability";
    case "price": return "Price";
    case "product_type": return "Product type";
    case "vendor": return "Brand";
    case "tag": return "Tag";
    case "category": return "Category";
    case "option": return parsed.name;
    default: return `${parsed.namespace}.${parsed.key}`;
  }
}

/** The group a filter's own values belong to, so its counts can leave that group out. */
function groupOf(parsed: ParsedKey): string {
  switch (parsed.kind) {
    case "availability": return "available";
    case "price": return "price";
    case "product_type": return "productType";
    case "vendor": return "productVendor";
    case "tag": return "tag";
    case "category": return "category";
    case "option": return `variantOption:${parsed.name.toLowerCase()}`;
    case "metafield": return `productMetafield:${parsed.namespace}.${parsed.key}`;
    default: return `variantMetafield:${parsed.namespace}.${parsed.key}`;
  }
}

/** The price filter's input: the range the shopper applied, to the cent, else the whole range (from 0 up to the dearest price). */
function priceInput(applied: ProductListQuery["filters"], currency: string, ceiling: string): string {
  const range = applied?.find((f) => f.price)?.price;
  if (!range || (range.min == null && range.max == null)) return `{"price":{"min":0,"max":${ceiling}}}`;
  const cents = (n: number) => decimal(priceBound(n, currency), currency).replace(/^(\d+)\.(\d)$/, "$1.$20");
  return `{"price":{"min":${range.min == null ? "0" : cents(range.min)},"max":${range.max == null ? ceiling : cents(range.max)}}}`;
}

const lower = (s: string) => s.toLowerCase();
const json = (o: unknown) => JSON.stringify(o);

/**
 * Up to this many distinct `(product, option, value)` triples, the option facet probes `cm__product_options` and `cm__product_option_values`
 * one by one by primary key; past it, one hash-joined pass over the shop's options and values avoids thousands of random key lookups and
 * avoids Postgres's 0.005 selectivity cliff on `lower(o.name) = lower($2)`.
 */
const FEW_OPTION_CHOICES = 600;

type Row = Record<string, unknown>;

export async function computeFilters(db: Queryable, orgId: string, currency: string, q: ProductListQuery, settings: FilterSetting[], nothingFound = false, presentment: Presentment | null = null): Promise<FilterNode[]> {
  // A search or collection that holds no product, with no filter applied, has no filters at all (Shopify: []).
  if (!settings.length || (nothingFound && !q.filters?.length)) return [];
  const activeCurrency = presentment?.currency ?? currency;
  const groups = filterGroups(orgId, q.filters, activeCurrency, presentment);
  const ceilingMinor = (r: Row | undefined): bigint | null => {
    if (!r) return null;
    if (!presentment) return r.max == null ? null : BigInt(String(r.max));
    const fixed = r.max_fixed == null ? null : BigInt(String(r.max_fixed));
    const fxShop = r.max_fx == null ? null : BigInt(String(r.max_fx));
    const fx = fxShop == null ? null : marketUnitPrice(fxShop, presentment.rate, presentment.adjustmentBp, presentment.rounding, exponentsOf(presentment.shopCurrency, presentment.currency));
    if (fixed != null && fx != null) return maxMinor(fixed, fx);
    return fixed ?? fx;
  };
  // The products every count starts from: the collection or search, and every active filter except the facet's own group.
  const from = q.collection
    ? sql`base.cm__products p join base.cm__collection_products cp on cp.org_id = p.org_id and cp.product_id = p.id and cp.collection_id = ${q.collection.id}`
    : sql`base.cm__products p`;
  const where = (...own: string[]): SQL => sql.join([
    sql`p.org_id = ${orgId} and ${visible(p)}`,
    ...searchConditions(q),
    ...[...groups].filter(([kind]) => !own.includes(kind)).map(([, frags]) => sql`(${sql.join(frags, sql` or `)})`),
  ], sql` and `);
  const rows = async (query: SQL) => (await db.execute<Row>(query)).rows;
  // `listed`: every variant a listing of `W` shows (LISTED_VARIANT's set: its own and its combined-listing children's), one row each, for the
  // facets that read them all. As a join condition LISTED_VARIANT can be neither hashed nor probed: each product was compared with every variant
  // of the shop, 29 s for 4,000 products. Here each product can only be probed, and what follows joins one materialized step to one table at a
  // time: with the variants joined beside the other tables, a planner short of statistics put two unrelated ones together first (over a minute
  // for 400 products). `offset 0` keeps a child's variants a probe of their own, where the planner otherwise read the whole shop's for each
  // product. `orgId` is a constant for the reason listedVariantExists gives.
  const listed = (W: SQL) => sql`listed as materialized (
    select p.id as product_id, v.id as variant_id from ${from}
    cross join lateral (
      select v.id from base.cm__variants v where v.org_id = ${orgId} and v.product_id = p.id
      union all select cv.id from base.cm__products c
        cross join lateral (select v.id from base.cm__variants v where v.org_id = ${orgId} and v.product_id = c.id offset 0) cv
        where c.org_id = ${orgId} and c.combined_listing_parent_id = p.id and ${visibleListingChild}
    ) v
    where ${W})`;
  const orNull = (v: string) => (v.length ? v : null);
  const hasAvailability = settings.some((s) => s.key === "availability");
  const hasPrice = settings.some((s) => s.key === "price");
  // In stock, out of stock and the dearest price, read in one pass over the variants the products of `base` list (LISTED_VARIANT's set). A product is
  // in stock when one of them can be bought (VARIANT_AVAILABLE) and out of stock when one cannot. The price and availability filters are left out of
  // `base` and read from the same pass, as filterGroups words them: `price` keeps the products with a variant in the first range applied (for the
  // counts), `available` those in stock or out of stock as applied (for the ceiling).
  // Stock is summed in one aggregate over the matched variants' levels, and the shop's variants are joined to the matched products as one set, not
  // probed per product: as three correlated `exists` (in stock, out of stock, the price) on a 25,000-product shop, each calling
  // base.cm__variant_sellable per variant, this was most of a search's time. A bundle still asks the function (the minimum over its components).
  const availabilityCounts = (base: SQL, apply: { price: boolean; available: boolean }) => {
    const range = apply.price ? priceRange(q.filters, activeCurrency) : null;
    const inRange = range ? marketPriceCondition(sql`mp.price_minor`, sql`l.price_minor`, range, presentment) : sql`true`;
    const wanted = apply.available ? (q.filters ?? []).flatMap((f) => (f.available == null ? [] : [f.available ? sql`x.yes` : sql`x.no`])) : [];
    const wantedCond = wanted.length ? sql`(${sql.join(wanted, sql` or `)})` : sql`true`;
    const variantCols = sql`v.id, v.price_minor, v.inventory_policy = 'continue' or not v.inventory_tracked as always`;
    const mpJoin = presentment ? sql`left join base.cm__market_prices mp on mp.org_id = ${orgId} and mp.market_id = ${presentment.marketId} and mp.variant_id = l.id` : sql``;
    const maxCols = presentment
      ? sql`max(mp.price_minor) as max_fixed, max(l.price_minor) filter (where mp.variant_id is null) as max_fx`
      : sql`max(l.price_minor) as max`;
    const outerMax = presentment
      ? sql`max(x.max_fixed) filter (where ${wantedCond}) as max_fixed, max(x.max_fx) filter (where ${wantedCond}) as max_fx`
      : sql`max(x.max) filter (where ${wantedCond}) as max`;
    return rows(sql`with matched as materialized (
        select p.id from ${from} where ${base}
      ), listed as materialized (
        select v.product_id, ${variantCols} from base.cm__variants v where v.org_id = ${orgId} and v.product_id in (select id from matched)
        union all select c.combined_listing_parent_id, ${variantCols} from base.cm__products c
          join base.cm__variants v on v.org_id = ${orgId} and v.product_id = c.id
          where c.org_id = ${orgId} and c.combined_listing_parent_id is not null and c.combined_listing_parent_id in (select id from matched)
            and ${visibleListingChild}
      ), counted as materialized (
        select distinct id from listed where not always
      ), active_locs as materialized (
        select id from base.cm__locations where org_id = ${orgId} and active and fulfills_online_orders
      ), stock as (
        -- Keep location filtering inside the aggregate so Postgres never multiplies counted x locations or distorts inventory selectivity.
        select i.variant_id as id,
          sum(i.on_hand::bigint - i.committed - i.reserved) filter (where i.location_id = any(array(select id from active_locs))) as n
        from base.cm__inventory_levels i
        where i.org_id = ${orgId} and i.variant_id in (select id from counted)
        group by i.variant_id
      ), bundled as (
        select distinct bc.bundle_variant_id as id from base.cm__bundle_components bc where bc.org_id = ${orgId} and bc.bundle_variant_id in (select id from counted)
      ), sellable as (
        select c.id, case when b.id is not null then base.cm__variant_sellable(${orgId}, c.id) else coalesce(s.n, 0) end > 0 as available
        from counted c left join stock s on s.id = c.id left join bundled b on b.id = c.id
      ), products as (
        select l.product_id, bool_or(l.always or sl.available) as yes, bool_or(not (l.always or sl.available)) as no, ${maxCols},
          bool_or(${inRange}) as in_range
        from listed l left join sellable sl on sl.id = l.id ${mpJoin} group by l.product_id
      )
      select count(*) filter (where x.in_range and x.yes)::int as yes, count(*) filter (where x.in_range and x.no)::int as no,
        ${outerMax}
      from matched m left join products x on x.product_id = m.id`).then(([r]) => r);
  };
  // When both availability and price are enabled (the default for every shop), one scan over the shared base computes both.
  let availabilityAndPrice: Promise<Row | undefined> | undefined;
  // On a collection the price ceiling also leaves availability out (capture 019); on a search the availability filter narrows it (capture 025).
  const loadAvailabilityAndPrice = () => (availabilityAndPrice ??= availabilityCounts(where("price", "available"), { price: true, available: !q.collection }));

  const build = async (setting: FilterSetting): Promise<FilterNode | null> => {
    const parsed = parseFilterKey(setting.key);
    if (!parsed) return null;
    const label = setting.label ?? defaultLabel(parsed);
    // On a collection the price ceiling also leaves availability out: with `available: true` applied, Shopify's ceiling still counts the collection's
    // sold-out products (capture 019). On a search the availability filter narrows it (capture 025).
    const W = parsed.kind === "price" && q.collection ? where("price", "available") : where(groupOf(parsed));
    const list = (id: string, values: FilterValueNode[], presentation: FilterNode["presentation"] = "TEXT"): FilterNode | null =>
      values.length ? { id, label, type: "LIST", presentation, values } : null;

    switch (parsed.kind) {
      case "availability": {
        // As on Shopify, a product is "in stock" when a variant can be bought and "out of stock" when a variant cannot: one product can be both.
        const r = hasPrice ? await loadAvailabilityAndPrice() : await availabilityCounts(where("price", "available"), { price: true, available: false });
        return list("filter.v.availability", [
          { id: "filter.v.availability.1", label: "In stock", count: Number(r?.yes ?? 0), input: json({ available: true }) },
          { id: "filter.v.availability.0", label: "Out of stock", count: Number(r?.no ?? 0), input: json({ available: false }) },
        ]);
      }
      case "price": {
        const r = hasAvailability
          ? await loadAvailabilityAndPrice()
          : presentment
            ? (await rows(sql`with matched as materialized (select p.id from ${from} where ${W}),
                listed as (
                  select v.id, v.price_minor from base.cm__variants v where v.org_id = ${orgId} and v.product_id in (select id from matched)
                  union all select v.id, v.price_minor from base.cm__products c
                    join base.cm__variants v on v.org_id = ${orgId} and v.product_id = c.id
                    where c.org_id = ${orgId} and c.combined_listing_parent_id is not null and c.combined_listing_parent_id in (select id from matched)
                      and ${visibleListingChild}
                )
                select max(mp.price_minor) as max_fixed, max(l.price_minor) filter (where mp.variant_id is null) as max_fx
                from listed l
                left join base.cm__market_prices mp on mp.org_id = ${orgId} and mp.market_id = ${presentment.marketId} and mp.variant_id = l.id`))[0]
            : (await rows(sql`select max((select max(v.price_minor) from base.cm__variants v where v.org_id = p.org_id and ${LISTED_VARIANT})) as max from ${from} where ${W}`))[0];
        const max = ceilingMinor(r);
        if (max == null) return null;
        return { id: "filter.v.price", label, type: "PRICE_RANGE", presentation: null, values: [
          // Shopify prints the ceiling as a float: 669.0.
          { id: "filter.v.price", label, count: 0, input: priceInput(q.filters, activeCurrency, decimal(String(max), activeCurrency)) },
        ] };
      }
      case "product_type":
      case "vendor": {
        const col = parsed.kind === "vendor" ? sql`p.vendor` : sql`p.product_type`;
        const r = await rows(sql`select min(${col}) as v, count(*)::int as n from ${from} where ${W} and ${col} <> '' group by lower(${col}) order by lower(min(${col})), min(${col})`);
        const id = parsed.kind === "vendor" ? "filter.p.vendor" : "filter.p.product_type";
        return list(id, r.map((x) => ({ id: `${id}.${lower(String(x.v))}`, label: String(x.v), count: Number(x.n), input: json(parsed.kind === "vendor" ? { productVendor: x.v } : { productType: x.v }) })));
      }
      case "tag": {
        const r = await rows(sql`select min(t) as v, count(distinct p.id)::int as n from ${from} cross join lateral unnest(p.tags) t where ${W} and t <> '' group by lower(t) order by lower(min(t)), min(t)`);
        return list("filter.p.tag", r.map((x) => ({ id: `filter.p.tag.${lower(String(x.v))}`, label: String(x.v), count: Number(x.n), input: json({ tag: x.v }) })));
      }
      case "option": {
        const r = await rows(sql`with ${listed(W)},
          chosen as materialized (select distinct listed.product_id, vov.option_id, vov.option_value_id from listed
            join base.cm__variant_option_values vov on vov.org_id = ${orgId} and vov.variant_id = listed.variant_id),
          opt_few as materialized (select count(*) <= ${FEW_OPTION_CHOICES} as yes from chosen),
          opt_rows as (
            select c.product_id, ov.name, ov.position, ov.swatch_color, ov.swatch_media_id
            from (select product_id, option_id, option_value_id from chosen limit ${FEW_OPTION_CHOICES}) c
            cross join lateral (select 1 from base.cm__product_options o
              where o.org_id = ${orgId} and o.id = c.option_id and lower(o.name) = lower(${parsed.name}) offset 0) mo
            cross join lateral (select ov.name, ov.position, ov.swatch_color, ov.swatch_media_id
              from base.cm__product_option_values ov where ov.org_id = ${orgId} and ov.id = c.option_value_id offset 0) ov
            where (select yes from opt_few)
            union all
            select c.product_id, ov.name, ov.position, ov.swatch_color, ov.swatch_media_id
            from (select o.id, (lower(o.name) = lower(${parsed.name})) as want from base.cm__product_options o
              where not (select yes from opt_few) and o.org_id = ${orgId} offset 0) o
            join (select ov.id, ov.option_id, ov.name, ov.position, ov.swatch_color, ov.swatch_media_id from base.cm__product_option_values ov
              where not (select yes from opt_few) and ov.org_id = ${orgId} offset 0) ov on ov.option_id = o.id
            join chosen c on c.option_id = o.id and c.option_value_id = ov.id
            where not (select yes from opt_few) and o.want
          )
          select min(ov.name) as v, count(distinct ov.product_id)::int as n, max(ov.swatch_color) as color, max(sm.url) as image_url, max(sm.legacy_id)::text as image_id
          from opt_rows ov
          left join lateral (select sm.url, sm.legacy_id from base.cm__media sm
            where ov.swatch_media_id is not null and sm.org_id = ${orgId} and sm.id = ov.swatch_media_id and sm.kind = 'image' offset 0) sm on true
          group by lower(ov.name) order by min(ov.position), lower(min(ov.name))`);
        const id = `filter.v.option.${lower(parsed.name)}`;
        const swatched = r.some((x) => x.color || x.image_url);
        return list(id, r.map((x) => {
          const img = x.image_url ? { id: null, url: String(x.image_url), altText: null, width: null, height: null } : null;
          return {
            id: `${id}.${lower(String(x.v))}`, label: String(x.v), count: Number(x.n), input: json({ variantOption: { name: parsed.name, value: x.v } }),
            swatch: x.color || img ? { color: orNull(String(x.color ?? "")), image: img && { id: gid("MediaImage", String(x.image_id)), alt: null, mediaContentType: "IMAGE", presentation: null, image: img, previewImage: img } } : null,
          };
        }), swatched ? "SWATCH" : "TEXT");
      }
      case "category": {
        // A category counts every product in it or below it, which is what filtering by it returns.
        const r = await rows(sql`with recursive ps as (select p.id as pid, p.category_id as cid from ${from} where ${W} and p.category_id is not null),
          chain as (
            select ps.pid, c.id, c.name, c.parent_id from ps join base.cm__taxonomy_categories c on c.org_id = ${orgId} and c.id = ps.cid
            union all select chain.pid, c.id, c.name, c.parent_id from chain join base.cm__taxonomy_categories c on c.org_id = ${orgId} and c.id = chain.parent_id)
          select id, name, count(distinct pid)::int as n from chain group by id, name order by lower(name), id`);
        return list("filter.p.t.category", r.map((x) => ({
          id: `filter.p.t.category.${lower(String(x.id))}`, label: String(x.name), count: Number(x.n), input: json({ category: { id: gid("TaxonomyCategory", String(x.id)) } }),
        })));
      }
      case "metafield":
      case "variant_metafield": {
        const variant = parsed.kind === "variant_metafield";
        const r = await rows(variant
          // Each variant's metafield is put beside the products that list it by grouping the two on the variant, not by joining them: short of
          // statistics, the planner compared every listed variant with every metafield, whichever index or order the join was written for. Only the listed variants
          // are kept, before any value is unpacked: the metafields are the whole shop's.
          ? sql`with ${listed(W)},
              paired as (select max(x.type) as type, max(x.value) as value, array_agg(x.product_id) filter (where x.product_id is not null) as product_ids from (
                  select variant_id as owner_id, product_id, null as type, null as value from listed
                  union all select m.owner_id, null, m.type, m.value from base.cm__metafields m
                    where m.org_id = ${orgId} and m.owner_type = 'PRODUCTVARIANT' and m.namespace = ${parsed.namespace} and m.key = ${parsed.key}
                ) x group by x.owner_id having count(x.type) > 0 and count(x.product_id) > 0)
              select min(val) as v, count(distinct product_id)::int as n from paired
              cross join lateral unnest(paired.product_ids) as product_id
              cross join lateral unnest(case when paired.type like 'list.%' then array(select jsonb_array_elements_text(paired.value::jsonb)) else array[paired.value] end) as val
              where val <> '' group by lower(val) order by lower(min(val)), min(val)`
          : sql`select min(val) as v, count(distinct p.id)::int as n from ${from}
              join base.cm__metafields m on m.org_id = p.org_id and m.owner_type = 'PRODUCT' and m.owner_id = p.id and m.namespace = ${parsed.namespace} and m.key = ${parsed.key}
              cross join lateral unnest(case when m.type like 'list.%' then array(select jsonb_array_elements_text(m.value::jsonb)) else array[m.value] end) as val
              where ${W} and val <> '' group by lower(val) order by lower(min(val)), min(val)`);
        const id = `filter.${variant ? "v" : "p"}.m.${parsed.namespace}.${parsed.key}`;
        const field = variant ? "variantMetafield" : "productMetafield";
        return list(id, r.map((x) => ({ id: `${id}.${lower(String(x.v))}`, label: String(x.v), count: Number(x.n), input: json({ [field]: { namespace: parsed.namespace, key: parsed.key, value: x.v } }) })));
      }
    }
  };
  const built = await Promise.all(settings.map(build));
  return built.filter((f): f is FilterNode => f != null);
}
