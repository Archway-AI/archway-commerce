import { and, eq, sql } from "drizzle-orm";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { prepared, projection } from "../db/prepared.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { cartLines, carts, discountCodes, discountRedeemCodes } from "../db/schema.ts";
import { discountToEngine } from "../pricing/load.ts";
import type { DiscountRow } from "../pricing/load.ts";
import { hasStill, stillUrl } from "../catalog/media-view.ts";
import type { PriceDiscount } from "./pricing.ts";

export type CartRow = typeof carts.$inferSelect;

export type Line = Pick<typeof cartLines.$inferSelect, "id" | "variantId" | "quantity" | "attributes" | "position" | "sellingPlanId">;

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
  requiresShipping: boolean;
  weightGrams: number;
  /** The product is a gift card: the pricing engine applies no discount to it and lets no gift card pay for it. */
  isGiftCard: boolean;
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
type CheckoutVariant = PricingVariant & { hasComponents: boolean };

export type BundleComponent = {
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

// The caller takes any required cart lock first. The lines and their variants share a snapshot.
// Both callers price the saved lines with the same variant data. Only the storefront needs
// display options, pictures, bundle descriptions and a stock estimate. Checkout reserves stock under lock.
const itemQuery = (view: "cart" | "checkout") => sql`
  with lines as (
    select id, variant_id as "variantId", quantity, attributes, position, selling_plan_id as "sellingPlanId"
    from base.cm__cart_lines where org_id = $1 and cart_id = $2
  ), variants as (
    select v.id, v.legacy_id::text as "legacyId", v.product_id as "productId", v.title, v.sku,
      v.price_minor::text as "priceMinor", v.compare_at_minor::text as "compareAtMinor",
      v.currency, v.inventory_tracked as "inventoryTracked", v.inventory_policy as "inventoryPolicy",
      case when p.published_at > now() then 'draft' when p.status = 'unlisted' then 'active' else p.status end as status,
      ${view === "checkout" ? sql`${hasComponents} as "hasComponents",` : sql`
      -- A bundle is sold from its components: the whole bundles they can make, with this cart's own held stock added back.
      case when ${hasComponents}
        then base.cm__variant_sellable(v.org_id, v.id, $2::uuid)::text else coalesce(stock.available, '0') end as available,
      coalesce((select jsonb_agg(jsonb_build_object('quantity', bc.quantity, 'variant', jsonb_build_object(
          'id', cv.id, 'legacyId', cv.legacy_id::text, 'title', cv.title, 'sku', cv.sku, 'priceMinor', cv.price_minor::text, 'currency', cv.currency, 'productId', cv.product_id,
          'product', jsonb_build_object('id', 'gid://shopify/Product/' || cp.legacy_id, 'legacyId', cp.legacy_id::text, 'title', cp.title, 'handle', cp.handle,
            'vendor', cp.vendor, 'productType', cp.product_type))) order by bc.position, bc.component_variant_id)
        from base.cm__bundle_components bc
        join base.cm__variants cv on cv.org_id = bc.org_id and cv.id = bc.component_variant_id
        join base.cm__products cp on cp.org_id = cv.org_id and cp.id = cv.product_id
        where bc.org_id = v.org_id and bc.bundle_variant_id = v.id), '[]'::jsonb) as components,`}
      jsonb_build_object('id', 'gid://shopify/Product/' || p.legacy_id, 'legacyId', p.legacy_id::text, 'title', p.title,
        'handle', p.handle, 'vendor', p.vendor, 'productType', p.product_type, 'tags', p.tags) as product,
      ${view === "cart" ? sql`
      case when m.id is not null then jsonb_build_object('id', 'gid://shopify/ProductImage/' || m.image_legacy_id,
        'imageLegacyId', m.image_legacy_id::text, 'url', ${stillUrl(sql`m`)}, 'altText', m.alt,
        'width', case when m.kind = 'image' then m.width else m.preview_width end,
        'height', case when m.kind = 'image' then m.height else m.preview_height end) end as image,
      coalesce(options.selected, '[]'::jsonb) as "selectedOptions",` : sql``}
      v.requires_shipping as "requiresShipping", coalesce(v.weight_grams, 0) as "weightGrams", p.is_gift_card as "isGiftCard",
      coalesce((select array_agg(cp.collection_id::text order by cp.collection_id) from base.cm__collection_products cp
        where cp.org_id = v.org_id and cp.product_id = v.product_id), '{}'::text[]) as "collectionIds",
      coalesce((select array_agg('gid://shopify/Collection/' || c.legacy_id order by cp.collection_id) from base.cm__collection_products cp
        join base.cm__collections c on c.org_id = cp.org_id and c.id = cp.collection_id
        where cp.org_id = v.org_id and cp.product_id = v.product_id), '{}'::text[]) as "collectionGids",
      coalesce((select jsonb_agg(jsonb_build_object('priceMinor', sp.price_minor::text, 'startsAt', extract(epoch from sp.starts_at)::bigint,
          'endsAt', extract(epoch from sp.ends_at)::bigint) order by sp.starts_at, sp.id)
        from base.cm__scheduled_prices sp where sp.org_id = v.org_id and sp.variant_id = v.id
          and (sp.ends_at is null or sp.ends_at > now() - interval '1 minute')), '[]'::jsonb) as scheduled
    from base.cm__variants v
    join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    ${view === "cart" ? sql`
    -- The variant's own picture; a variant without one shows the product's first picture, as Shopify does.
    left join lateral (
      select m0.* from base.cm__media m0
      where m0.org_id = v.org_id and ${hasStill(sql`m0`)} and (m0.id = v.media_id or m0.product_id = v.product_id)
      order by (m0.id = v.media_id) desc nulls last, (m0.kind = 'image') desc, m0.position, m0.legacy_id limit 1
    ) m on true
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
      select greatest(0, coalesce(sum(i.on_hand::bigint - i.committed - i.reserved), 0) + coalesce((
        select sum(r.quantity) from base.cm__inventory_reservations r
          join base.cm__checkouts co on co.org_id = r.org_id and co.id = r.checkout_id
          join base.cm__locations rl on rl.org_id = r.org_id and rl.id = r.location_id and rl.active and rl.fulfills_online_orders
        where r.org_id = v.org_id and r.variant_id = v.id and r.status = 'active' and co.cart_id = $2 and co.status = 'open'
      ), 0))::text as available
      from base.cm__inventory_levels i
        join base.cm__locations loc on loc.org_id = i.org_id and loc.id = i.location_id and loc.active and loc.fulfills_online_orders
      where i.org_id = v.org_id and i.variant_id = v.id
    ) stock on true` : sql``}
    -- The variants asked for and the ones already in the cart. One side per index (org_id, legacy_id and org_id, cart_id); an OR between
    -- them made the planner scan every variant of the shop (load/README.md, "Fixes").
    where v.org_id = $1 and v.id in (
      ${view === "cart" ? sql`
      select v2.id from base.cm__variants v2 where v2.org_id = $1 and v2.legacy_id = any($3::bigint[])
      union` : sql``}
      select "variantId" from lines
    )
  )
  select coalesce((select json_agg(l order by position, id) from lines l), '[]') as lines,
    coalesce((select json_agg(v) from variants v), '[]') as variants`;

const readItems = prepared<[orgId: string, cartId: string, requested: string[]], { lines: Line[]; variants: Variant[] }>(
  "cart_items", itemQuery("cart"));
const readCheckoutItems = prepared<[orgId: string, cartId: string], { lines: Line[]; variants: CheckoutVariant[] }>(
  "checkout_items", itemQuery("checkout"));

export async function loadCheckoutItems(tx: Queryable, orgId: string, cartId: string) {
  return (await readCheckoutItems(tx, orgId, cartId))[0];
}

export async function loadCartItems(tx: Queryable, orgId: string, cartId: string, requested: string[]) {
  return (await readItems(tx, orgId, cartId, requested))[0];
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

/**
 * Counts a use of a code (1) or gives one back (-1) on the row that holds it: the discount's first code, else a bulk-added code's own row. A use
 * given back never takes a count below 0. Counting past the limit raises a check violation, on either table. False when no row holds the code.
 */
export async function countCodeUse(tx: Tx, orgId: string, code: string, delta: 1 | -1) {
  const upper = code.toUpperCase();
  const first = await tx.update(discountCodes).set({ usedCount: sql`${discountCodes.usedCount} + ${delta}`, version: sql`${discountCodes.version} + 1` })
    .where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.code, upper), delta < 0 ? sql`${discountCodes.usedCount} > 0` : undefined))
    .returning({ id: discountCodes.id });
  if (first.length) return true;
  const bulk = await tx.update(discountRedeemCodes).set({ usedCount: sql`${discountRedeemCodes.usedCount} + ${delta}` })
    .where(and(eq(discountRedeemCodes.orgId, orgId), eq(discountRedeemCodes.code, upper), delta < 0 ? sql`${discountRedeemCodes.usedCount} > 0` : undefined))
    .returning({ id: discountRedeemCodes.id });
  return bulk.length > 0;
}

const upsertLines = prepared<[orgId: string, cartId: string, lines: string], never>("cart_upsert_lines", sql`
  insert into base.cm__cart_lines (org_id, id, cart_id, variant_id, quantity, attributes, position, selling_plan_id)
    select $1, id, $2, "variantId", quantity, attributes, position, "sellingPlanId"
    from jsonb_to_recordset($3::jsonb) as l(id uuid, "variantId" uuid, quantity int, attributes jsonb, position int, "sellingPlanId" uuid)
  on conflict (org_id, id) do update set variant_id = excluded.variant_id, quantity = excluded.quantity,
    attributes = excluded.attributes, selling_plan_id = excluded.selling_plan_id
    where cm__cart_lines.cart_id = excluded.cart_id`);

const deleteLines = prepared<[orgId: string, cartId: string, ids: string[]], never>("cart_delete_lines", sql`
  delete from base.cm__cart_lines where org_id = $1 and cart_id = $2 and id = any($3::uuid[])`);
// The cart's buyer fields as the write left them. `bound` stamps the address with its holder now (emailHolderId, emailWrittenAt); otherwise
// the stamp trigger alone decides. Two statements, so each sets exactly the columns it always set.
type CartUpdate = [orgId: string, id: string, buyerEmail: string | null, buyerPhone: string | null, buyerCountry: string | null, currency: string, marketId: string | null,
  verifiedCustomerId: string | null, verifiedSessionId: string | null, note: string | null, attributes: string, discountCodes: string[], giftCardKeys: string[], deliveryAddress: string | null];
const cartSet = sql`buyer_email = $3, buyer_phone = $4, buyer_country = $5, currency = $6, market_id = $7, verified_customer_id = $8, verified_session_id = $9,
  note = $10, attributes = $11::jsonb, discount_codes = $12::text[], gift_card_ids = $13::uuid[], delivery_address = $14::jsonb`;
const updateCart = prepared<CartUpdate, CartRow>("cart_save", sql`
  update base.cm__carts set ${cartSet}, version = version + 1, updated_at = clock_timestamp()
  where org_id = $1 and id = $2 returning ${cartResult.columns}`, cartResult);
const updateBoundCart = prepared<CartUpdate, CartRow>("cart_save_bound", sql`
  update base.cm__carts set ${cartSet}, email_holder_id = base.cm_email_holder_at($1::uuid, $3, clock_timestamp()), email_written_at = clock_timestamp(),
    version = version + 1, updated_at = clock_timestamp()
  where org_id = $1 and id = $2 returning ${cartResult.columns}`, cartResult);

/** `bound`: a customer was bound to the cart by this write. Its address is stamped with who holds it now (the stamp trigger moves it only when the address changes, and a cart that already carried the address would keep the earlier holder's). */
export async function saveCart(tx: Tx, orgId: string, cart: CartRow, before: readonly Line[], after: ReadonlyMap<string, Line>, bound = false) {
  const prior = new Set(before);
  const removed = before.filter(line => !after.has(line.id)).map(line => line.id);
  const changed = [...after.values()].filter(line => !prior.has(line));

  if (removed.length) await deleteLines(tx, orgId, cart.id, removed);
  if (changed.length) await upsertLines(tx, orgId, cart.id, JSON.stringify(changed));

  const [saved] = await (bound ? updateBoundCart : updateCart)(tx, orgId, cart.id, cart.buyerEmail, cart.buyerPhone, cart.buyerCountry, cart.currency, cart.marketId,
    cart.verifiedCustomerId, cart.verifiedSessionId, cart.note, JSON.stringify(cart.attributes), cart.discountCodes, cart.giftCardKeys,
    cart.deliveryAddress === null ? null : JSON.stringify(cart.deliveryAddress));
  return saved;
}
