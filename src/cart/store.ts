import { sql } from "drizzle-orm";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { prepared, projection } from "../db/prepared.ts";
import type { Attribute, OrderLineComponent } from "../db/schema.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { cartLines, carts, discountCodes } from "../db/schema.ts";
import { discountToEngine } from "../pricing/load.ts";
import type { DiscountRow } from "../pricing/load.ts";
import { hasStill, stillUrl } from "../catalog/media-view.ts";
import type { PriceDiscount } from "./pricing.ts";

export type CartRow = typeof carts.$inferSelect;

export type Line = Pick<typeof cartLines.$inferSelect, "id" | "variantId" | "quantity" | "attributes" | "position" | "sellingPlanId" | "discountable"> & {
  /** Present only on the in-memory projection, never written to cm__cart_lines. */
  transform?: {
    title?: string;
    imageUrl?: string;
    components?: OrderLineComponent[];
    mergedFrom?: { lineId: string; quantity: number }[];
  };
};

// A cart line's variant with the product, image, options and stock the cart needs. Joined in one query, so it
// is a read model, not a table row. The ids and money are strings, as pg returns bigint and as the SQL casts them.
export type Variant = {
  id: string;
  legacyId: string;
  productId: string;
  title: string;
  sku: string | null;
  priceMinor: string;
  compareAtMinor: string | null;
  currency: string;
  inventoryTracked: boolean;
  inventoryPolicy: "deny" | "continue";
  available: string;
  status: "active" | "draft" | "archived";
  product: { id: string; legacyId: string; title: string; handle: string; vendor: string; productType: string; tags?: string[] };
  image: { id: string | null; imageLegacyId: string | null; url: string; altText: string | null; width: number | null; height: number | null } | null;
  selectedOptions: { name: string; value: string }[];
  taxable: boolean;
  requiresShipping: boolean;
  weightGrams: number;
  /** The product is a gift card: the pricing engine applies no discount to it and lets no gift card pay for it. */
  isGiftCard: boolean;
  /** Whether built-in order-level and line-level discounts may apply to this product (db/0875). */
  discountable: boolean;
  /** The collections the variant's product is in: what a collection discount is matched against. */
  collectionIds: string[];
  /** Storefront Collection GIDs for Shopify Functions `inCollection`/`inAnyCollection` queries. */
  collectionGids?: string[];
  /** Scheduled sale prices that have not ended. The engine decides which one is in force. */
  scheduled: { priceMinor: string; startsAt: number; endsAt: number | null }[];
  /** The component variants of a bundle, with how many of each one bundle holds. Empty for an ordinary variant. */
  components: BundleComponent[];
};

export type PricingVariant = Omit<Variant, "available" | "components" | "image" | "selectedOptions">;
/** `taxCode` is the product's provider tax code (db/0883), read for checkout only. */
type CheckoutVariant = PricingVariant & { hasComponents: boolean; taxCode: string | null };

export type BundleComponent = {
  attributes?: Attribute[];
  weightMinor?: bigint;
  requiresShipping?: boolean;
  availableForSale?: boolean;
  quantity: number;
  variant: {
    id: string; legacyId: string; title: string; sku: string | null; priceMinor: string; currency: string; productId: string;
    product: { id: string; legacyId: string; title: string; handle: string; vendor: string; productType: string; tags?: string[] };
  };
};

const cartResult = projection(allColumns(carts));
const cartSelect = sql`select ${cartResult.columns} from base.cm__carts
  where org_id = $1 and token = $2 and key_sha256 = $3`;
type CartKey = [orgId: string, token: string, hash: string];
const readCart = prepared<CartKey, CartRow>("cart_by_key", cartSelect, cartResult);
const lockCart = prepared<CartKey, CartRow>("cart_by_key_lock", sql`${cartSelect} for update`, cartResult);

export async function loadCart(tx: Queryable, orgId: string, token: string, hash: string, lock: boolean) {
  const [row] = await (lock ? lockCart : readCart)(tx, orgId, token, hash);
  return row;
}

const hasComponents = sql`exists (select 1 from base.cm__bundle_components bc where bc.org_id = v.org_id and bc.bundle_variant_id = v.id)`;

type ItemView = "checkout" | "saved" | "one" | "many" | "createOne" | "transform";

// The caller takes any required cart lock first. The lines and their variants share a snapshot.
// Both callers price the saved lines with the same variant data. Only the storefront needs
// display options, pictures, bundle descriptions and a stock estimate. Checkout reserves stock under lock.
// Cart reads split by requested-variant shape (none, one, many, or a brand-new cart with one) so
// PostgreSQL does not keep re-planning against `any($3::bigint[])`'s 10-row generic estimate or
// fall back to a Seq Scan on cm__variants under ARCHWAY_PG_PREPARED=1.
const itemQuery = (view: ItemView) => {
  const isCheckout = view === "checkout";
  const isCreate = view === "createOne";
  const variantFilter = view === "transform" ? sql`v.legacy_id = any($3::bigint[])` : isCreate
    ? sql`v.legacy_id = $2::bigint`
    : view === "one"
      ? sql`v.id in (
      select v2.id from base.cm__variants v2 where v2.org_id = $1 and v2.legacy_id = $3::bigint
      union
      select "variantId" from lines
    )`
      : view === "many"
        ? sql`v.id in (
      select v2.id from base.cm__variants v2 where v2.org_id = $1 and v2.legacy_id = any($3::bigint[])
      union
      select "variantId" from lines
    )`
        : sql`v.id in (select "variantId" from lines)`;
  return sql`
  with ${isCreate || view === "transform" ? sql`` : sql`lines as (
    select id, variant_id as "variantId", quantity, attributes, position, selling_plan_id as "sellingPlanId", discountable
    from base.cm__cart_lines where org_id = $1 and cart_id = $2
  ), `}variants as (
    select v.id, v.legacy_id::text as "legacyId", v.product_id as "productId", v.title, v.sku,
      v.price_minor::text as "priceMinor", v.compare_at_minor::text as "compareAtMinor",
      v.currency, v.inventory_tracked as "inventoryTracked", v.inventory_policy as "inventoryPolicy",
      case when p.published_at > now() then 'draft' when p.status = 'unlisted' then 'active' else p.status end as status,
      ${view === "transform" ? sql`
      ${hasComponents} as "hasComponents", p.tax_code as "taxCode",
      (select spp.profile_id from base.cm__shipping_profile_products spp
        join base.cm__shipping_profiles sp on sp.org_id = spp.org_id and sp.id = spp.profile_id and not sp.is_default
        where spp.org_id = v.org_id and spp.product_id = v.product_id) as "shippingProfileId",` : sql``}
      ${isCheckout ? sql`${hasComponents} as "hasComponents", p.tax_code as "taxCode",` : sql`
      -- A bundle is sold from its components: the whole bundles they can make, with this cart's own held stock added back.
      case when bundles.components is not null
        then base.cm__variant_sellable(v.org_id, v.id, ${isCreate ? sql`null::uuid` : sql`$2::uuid`})::text else coalesce(stock.available, '0') end as available,
      coalesce(bundles.components, '[]'::jsonb) as components,`}
      jsonb_build_object('id', 'gid://shopify/Product/' || p.legacy_id, 'legacyId', p.legacy_id::text, 'title', p.title,
        'handle', p.handle, 'vendor', p.vendor, 'productType', p.product_type, 'tags', p.tags) as product,
      ${isCheckout ? sql`` : sql`
      case when m.id is not null then jsonb_build_object('id', 'gid://shopify/ProductImage/' || m.image_legacy_id,
        'imageLegacyId', m.image_legacy_id::text, 'url', ${stillUrl(sql`m`)}, 'altText', m.alt,
        'width', case when m.kind = 'image' then m.width else m.preview_width end,
        'height', case when m.kind = 'image' then m.height else m.preview_height end) end as image,
      coalesce(options.selected, '[]'::jsonb) as "selectedOptions",`}
      v.taxable as "taxable", v.requires_shipping as "requiresShipping", coalesce(v.weight_grams, 0) as "weightGrams", p.is_gift_card as "isGiftCard", p.discountable as "discountable",
      coalesce(col.ids, '{}'::text[]) as "collectionIds",
      coalesce(col.gids, '{}'::text[]) as "collectionGids",
      coalesce((select jsonb_agg(jsonb_build_object('priceMinor', sp.price_minor::text, 'startsAt', extract(epoch from sp.starts_at)::bigint,
          'endsAt', extract(epoch from sp.ends_at)::bigint) order by sp.starts_at, sp.id)
        from base.cm__scheduled_prices sp where sp.org_id = v.org_id and sp.variant_id = v.id
          and (sp.ends_at is null or sp.ends_at > now() - interval '1 minute')), '[]'::jsonb) as scheduled
    from base.cm__variants v
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    left join lateral (
      select array_agg(cp.collection_id::text order by cp.collection_id) as ids,
        array_agg('gid://shopify/Collection/' || c.legacy_id order by cp.collection_id) as gids
      from base.cm__collection_products cp
      join base.cm__collections c on c.org_id = cp.org_id and c.id = cp.collection_id
      where cp.org_id = v.org_id and cp.product_id = v.product_id
    ) col on true
    ${isCheckout ? sql`` : sql`
    -- The variant's own picture; a variant without one shows the product's first picture, as Shopify does.
    left join lateral (
      select m0.id, m0.image_legacy_id, m0.kind, m0.url, m0.preview_url, m0.alt, m0.width, m0.height, m0.preview_width, m0.preview_height
      from base.cm__media m0
      where m0.org_id = v.org_id and ${hasStill(sql`m0`)} and (m0.id = v.media_id or m0.product_id = v.product_id)
      order by (m0.id = v.media_id) desc nulls last, (m0.kind = 'image') desc, m0.position, m0.legacy_id limit 1
    ) m on true
    left join lateral (
      select jsonb_agg(jsonb_build_object('quantity', bc.quantity, 'variant', jsonb_build_object(
          'id', cv.id, 'legacyId', cv.legacy_id::text, 'title', cv.title, 'sku', cv.sku, 'priceMinor', cv.price_minor::text, 'currency', cv.currency, 'productId', cv.product_id,
          'product', jsonb_build_object('id', 'gid://shopify/Product/' || cp.legacy_id, 'legacyId', cp.legacy_id::text, 'title', cp.title, 'handle', cp.handle,
            'vendor', cp.vendor, 'productType', cp.product_type))) order by bc.position, bc.component_variant_id) as components
      from base.cm__bundle_components bc
      join base.cm__variants cv on cv.org_id = bc.org_id and cv.id = bc.component_variant_id
      join base.cm__products cp on cp.org_id = cv.org_id and cp.id = cv.product_id
      where bc.org_id = v.org_id and bc.bundle_variant_id = v.id
    ) bundles on true
    left join lateral (
      select jsonb_agg(jsonb_build_object('name', o.name, 'value', ov.name)
        order by o.position, o.id) as selected
      from base.cm__variant_option_values choices
      join base.cm__product_options o on o.org_id = choices.org_id and o.id = choices.option_id
      join base.cm__product_option_values ov on ov.org_id = choices.org_id and ov.id = choices.option_value_id
      where choices.org_id = v.org_id and choices.variant_id = v.id and o.product_id = p.id
    ) options on true
    left join lateral (
      -- Only active locations count, as in reserveStock. The stock this cart's own open checkout holds is available to this cart:
      -- without it, editing the cart on the way back from checkout would delete the lines the checkout holds.
      select greatest(0, coalesce(sum(i.on_hand::bigint - i.committed - i.reserved), 0)${isCreate ? sql`` : sql` + coalesce((
        select sum(r.quantity) from base.cm__inventory_reservations r
          join base.cm__checkouts co on co.org_id = r.org_id and co.id = r.checkout_id
          join base.cm__locations rl on rl.org_id = r.org_id and rl.id = r.location_id and rl.active and rl.fulfills_online_orders
        where r.org_id = v.org_id and r.variant_id = v.id and r.status = 'active' and co.cart_id = $2 and co.status = 'open'
      ), 0)`})::text as available
      from base.cm__inventory_levels i
        join base.cm__locations loc on loc.org_id = i.org_id and loc.id = i.location_id and loc.active and loc.fulfills_online_orders
      where i.org_id = v.org_id and i.variant_id = v.id
    ) stock on true`}
    -- The variants asked for and the ones already in the cart. One side per index (org_id, legacy_id and org_id, cart_id); an OR between
    -- them made the planner scan every variant of the shop (load/README.md, "Fixes").
    where v.org_id = $1 and ${variantFilter}
  )
  select ${isCreate || view === "transform" ? sql`'[]'::json` : sql`coalesce((select json_agg(l order by position, id) from lines l), '[]')`} as lines,
    coalesce((select json_agg(v) from variants v), '[]') as variants`;
};

export type TransformVariant = Variant & CheckoutVariant & { shippingProfileId: string | null };
export const readTransformItems = prepared<[orgId: string, cartId: string, requested: string[]], { variants: TransformVariant[] }>(
  "cart_transform_items", itemQuery("transform"));

const readItems = prepared<[orgId: string, cartId: string, requested: string[]], { lines: Line[]; variants: Variant[] }>(
  "cart_items", itemQuery("many"));
const readSavedItems = prepared<[orgId: string, cartId: string], { lines: Line[]; variants: Variant[] }>(
  "cart_items_saved", itemQuery("saved"));
const readOneItem = prepared<[orgId: string, cartId: string, requested: string], { lines: Line[]; variants: Variant[] }>(
  "cart_items_one", itemQuery("one"));
const readCreateOneItem = prepared<[orgId: string, requested: string], { lines: Line[]; variants: Variant[] }>(
  "cart_items_create_one", itemQuery("createOne"));
const readCheckoutItems = prepared<[orgId: string, cartId: string], { lines: Line[]; variants: CheckoutVariant[] }>(
  "checkout_items", itemQuery("checkout"));

export async function loadCheckoutItems(tx: Queryable, orgId: string, cartId: string) {
  return (await readCheckoutItems(tx, orgId, cartId))[0];
}

export async function loadCartItems(tx: Queryable, orgId: string, cartId: string, requested: string[]) {
  const unique = requested.length <= 1 ? requested : [...new Set(requested)];
  if (unique.length === 0) return (await readSavedItems(tx, orgId, cartId))[0];
  if (unique.length === 1) return (await readOneItem(tx, orgId, cartId, unique[0]))[0];
  return (await readItems(tx, orgId, cartId, unique))[0];
}

/** Variant lookup for a cart that is not in the database yet (cartCreate): no saved lines or open checkout exist. */
export async function loadNewCartItems(tx: Queryable, orgId: string, cartId: string, requested: string[]) {
  const unique = requested.length <= 1 ? requested : [...new Set(requested)];
  if (unique.length === 0) return { lines: [] as Line[], variants: [] as Variant[] };
  if (unique.length === 1) return (await readCreateOneItem(tx, orgId, unique[0]))[0];
  return (await readItems(tx, orgId, cartId, unique))[0];
}

/** The stored spelling of an entered code: its upper case, when that is the same code in both folds; undefined when it is not ("paß25"). */
export const storedCodeAs = (code: string): string | undefined => (code.toLowerCase() === code.toUpperCase().toLowerCase() ? code.toUpperCase() : undefined);

const discountFields = allColumns(discountCodes);
type CodeRow = { code: string; uses: number; discount: (string | null)[] };
const readCodes = prepared<[orgId: string, codes: string[]], CodeRow>("cart_codes", sql`
  select code, used_count as uses, ${packRow(discountFields)} as discount from base.cm__discount_codes
  where org_id = $1 and method = 'code' and code = any($2::text[])`);
const readBulkCodes = prepared<[orgId: string, codes: string[]], CodeRow>("cart_bulk_codes", sql`
  select r.code, r.used_count as uses, ${packRow(discountFields)} as discount from base.cm__discount_redeem_codes r
  join base.cm__discount_codes on cm__discount_codes.org_id = r.org_id and cm__discount_codes.id = r.discount_id
  where r.org_id = $1 and cm__discount_codes.method = 'code' and r.code = any($2::text[])`);

/**
 * The discounts behind the codes a cart carries, in the order entered. A code is a discount's first code or one added to it in bulk (db/0738),
 * read only when the first-code table has no row for it; a bulk code is its discount with that code and that code's own uses, since the
 * discount's limit applies to each code. The engine gets the code as stored and matches the entered code to it by lower case, so an entered
 * code is a stored code only when it is that code in both folds (base's rule): "paß25" upper-cases to PASS25 but is not found. A code with no
 * row is reported as not found; the engine judges the rest.
 * A discount enters the engine once: of its codes in the cart, the first with uses left, else the first entered. Its other codes are refused.
 * `rows`, when given, is filled with the stored row of each discount read, by id (its first code and its own uses, whichever code found it).
 */
export async function loadDiscounts(tx: Tx, orgId: string, codes: string[], rows?: Map<string, DiscountRow>): Promise<PriceDiscount[]> {
  if (!codes.length) return [];
  const wanted = [...new Set(codes.map(code => code.toUpperCase()))];
  const read = await readCodes(tx, orgId, wanted);
  const found = new Set(read.map((r) => r.code));
  const missing = [...new Set(codes.map(storedCodeAs))].filter((code): code is string => code !== undefined && !found.has(code));
  if (missing.length) read.push(...await readBulkCodes(tx, orgId, missing));
  const byCode = new Map(read.map(({ code, discount, uses }) => {
    const row = unpackRow(discountFields, discount);
    rows?.set(row.id, row);
    return [code, { ...discountToEngine(row), code, usedCount: uses }];
  }));
  const definitions = codes.map(code => { const stored = storedCodeAs(code); return stored === undefined ? undefined : byCode.get(stored); });
  const usesLeft = (d: NonNullable<(typeof definitions)[number]>) => d.usageLimit == null || (d.usedCount ?? 0) < d.usageLimit;
  const chosen = new Map<string, number>();
  definitions.forEach((d, i) => {
    if (!d) return;
    const current = chosen.get(d.id);
    if (current === undefined || (!usesLeft(definitions[current]!) && usesLeft(d))) chosen.set(d.id, i);
  });
  return codes.map((code, i) => {
    const definition = definitions[i];
    if (!definition) return { code, unavailable: "DISCOUNT_NOT_FOUND" as const };
    if (chosen.get(definition.id) !== i) return { code, unavailable: "DISCOUNT_USAGE_LIMIT_REACHED" as const };
    return { code, definition };
  });
}

const DISCOUNT_USE_SHARDS = 64;

/** Deterministic shard index (0..63) for an uncapped discount code use, keyed by checkout id so open/release hit the same bucket. */
export function discountUseShard(checkoutId?: string | null): number {
  if (!checkoutId) return 0;
  let hash = 2166136261;
  for (let i = 0; i < checkoutId.length; i++) {
    hash ^= checkoutId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % DISCOUNT_USE_SHARDS;
}

const countCodeUseQuery = prepared<[orgId: string, code: string, delta: number, shard: number], { ok: boolean }>("count_code_use", sql`
  select base.cm_count_discount_code_use($1::uuid, $2::text, $3::int, $4::smallint) as ok`);

/**
 * Counts a use of a code (1) or gives one back (-1). Uncapped first-code discounts use sharded counters
 * (base.cm__discount_code_use_shards, db/0878) to avoid serializing high-concurrency checkouts on
 * cm__discount_codes; capped first codes update cm__discount_codes directly; bulk-added codes update
 * cm__discount_redeem_codes directly. Counting past the limit raises a check violation. False when no row holds the code.
 */
export async function countCodeUse(tx: Tx, orgId: string, code: string, delta: 1 | -1, checkoutId?: string | null) {
  const [row] = await countCodeUseQuery(tx, orgId, code.toUpperCase(), delta, discountUseShard(checkoutId));
  return Boolean(row?.ok);
}

const upsertLines = prepared<[orgId: string, cartId: string, lines: string], never>("cart_upsert_lines", sql`
  insert into base.cm__cart_lines (org_id, id, cart_id, variant_id, quantity, attributes, position, selling_plan_id, discountable)
    select $1, id, $2, "variantId", quantity, attributes, position, "sellingPlanId", coalesce(discountable, true)
    from jsonb_to_recordset($3::jsonb) as l(id uuid, "variantId" uuid, quantity int, attributes jsonb, position int, "sellingPlanId" uuid, discountable boolean)
  on conflict (org_id, id) do update set variant_id = excluded.variant_id, quantity = excluded.quantity,
    attributes = excluded.attributes, selling_plan_id = excluded.selling_plan_id, discountable = excluded.discountable
    where cm__cart_lines.cart_id = excluded.cart_id`);

const deleteLines = prepared<[orgId: string, cartId: string, ids: string[]], never>("cart_delete_lines", sql`
  delete from base.cm__cart_lines where org_id = $1 and cart_id = $2 and id = any($3::uuid[])`);
// A new verified binding stamps the current address holder. Ordinary changes rely on the stamp trigger.
type CartUpdate = [orgId: string, id: string, buyerEmail: string | null, buyerPhone: string | null, buyerCountry: string | null, currency: string, marketId: string | null,
  verifiedCustomerId: string | null, verifiedSessionId: string | null, note: string | null, attributes: string, discountCodes: string[], giftCardKeys: string[], deliveryAddress: string | null,
  selectedDeliveryOptions: string | null, deliveryAddressId: string | null, billingAddress: string | null, freePayment: boolean];
const cartSet = sql`buyer_email = $3, buyer_phone = $4, buyer_country = $5, currency = $6, market_id = $7, verified_customer_id = $8, verified_session_id = $9,
  note = $10, attributes = $11::jsonb, discount_codes = $12::text[], gift_card_ids = $13::uuid[], delivery_address = $14::jsonb, selected_delivery_options = $15::jsonb, delivery_address_id = $16::uuid, billing_address = $17::jsonb,
  free_payment_version = case when $18::boolean then version + 1 end`;
const updateCart = prepared<CartUpdate, CartRow>("cart_save", sql`
  update base.cm__carts set ${cartSet}, version = version + 1, updated_at = clock_timestamp()
  where org_id = $1 and id = $2 returning ${cartResult.columns}`, cartResult);
const updateBoundCart = prepared<CartUpdate, CartRow>("cart_save_bound", sql`
  update base.cm__carts set ${cartSet}, email_holder_id = base.cm_email_holder_at($1::uuid, $3, clock_timestamp()), email_written_at = clock_timestamp(),
    version = version + 1, updated_at = clock_timestamp()
  where org_id = $1 and id = $2 returning ${cartResult.columns}`, cartResult);

const clearPersonalData = prepared<CartUpdate, CartRow>("cart_save_clear", sql`
  update base.cm__carts set ${cartSet}, cart_metafields = '[]'::jsonb, use_store_credit = false,
    version = version + 1, updated_at = clock_timestamp()
  where org_id = $1 and id = $2 returning ${cartResult.columns}`, cartResult);
export async function saveCart(tx: Tx, orgId: string, cart: CartRow, before: readonly Line[], after: ReadonlyMap<string, Line>, mode: "normal" | "bind" | "clear" | "payment") {
  const prior = new Set(before);
  const removed = before.filter(line => !after.has(line.id)).map(line => line.id);
  const changed = [...after.values()].filter(line => !prior.has(line));

  if (removed.length) await deleteLines(tx, orgId, cart.id, removed);
  if (changed.length) await upsertLines(tx, orgId, cart.id, JSON.stringify(changed));

  const save = mode === "clear" ? clearPersonalData : mode === "bind" ? updateBoundCart : updateCart;
  const [saved] = await save(tx, orgId, cart.id, cart.buyerEmail, cart.buyerPhone, cart.buyerCountry, cart.currency, cart.marketId,
    cart.verifiedCustomerId, cart.verifiedSessionId, cart.note, JSON.stringify(cart.attributes), cart.discountCodes, cart.giftCardKeys,
    cart.deliveryAddress === null ? null : JSON.stringify(cart.deliveryAddress), cart.selectedDeliveryOptions ? JSON.stringify(cart.selectedDeliveryOptions) : null, cart.deliveryAddressId,
    cart.billingAddress ? JSON.stringify(cart.billingAddress) : null, mode === "payment");
  if (mode === "clear") {
    // A guest can have an address or a gift message without an email, phone or
    // customer ID. The buyer transfer trigger alone cannot detect that clear.
    await tx.execute(sql`update base.cm__function_runs
      set input_json = null, output_json = null, logs = '', error_message = null
      where org_id = ${orgId} and cart_id = ${cart.id}
        and (input_json is not null or output_json is not null or logs <> '' or error_message is not null)`);
  }
  return saved;
}
