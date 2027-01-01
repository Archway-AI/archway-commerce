// What the hosted checkout page, the thank-you page and the "confirming your payment" page show of a shop, in one statement: its brand and contact
// address, its policies, its checkout theme, its verified domains and settings (its host rule), its checkout blocks, its connected custom pixels, the
// thumbnails and catalog ids of the page's lines and, for an order, the gift cards it was paid with and the ones it bought. Before, each was a read of
// its own (up to fourteen on a page, some of them sent at once on one connection inside a read-only scope); each answer below is the one that read gave.
// The settings rows are decoded (their secrets opened) only when the page needs the shop's host rule (a theme logo, a block icon or action).
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { prepared } from "../db/prepared.ts";
import type { PixelRow } from "../pixels/store.ts";
import { urlPolicyFrom, type UrlPolicy } from "../notifications/urls.ts";
import type { ShopUrls } from "../shop/checkout-theme.ts";
import { sealedOf, shopSettingsFrom, type ShopSettingsRow } from "../shop/settings.ts";
import { shopDeksFor } from "../shop/shop-keys.ts";
import { CATALOG_CTES, CATALOG_CTES_SMALL, CATALOG_SMALL_LIMIT, catalogKeys, catalogOf, padUuidSlots, type Catalog, type SmallUuidSlots } from "./analytics-data.ts";

type PixelJson = Omit<PixelRow, "createdAt" | "updatedAt"> & { createdAt: string; updatedAt: string };
type Row = {
  shop: { name: string; wide: string | null; square: string | null; contactEmail: string | null } | null;
  policies: { kind: string; title: string; handle: string }[];
  settings: { theme: unknown } | null;
  privacy: { checkoutEmailMarketingEnabled: boolean } | null;
  domains: string[];
  settings_rows: ShopSettingsRow[];
  blocks: { blocks: unknown; version: number } | null;
  pixels: PixelJson[];
  catalog: Catalog;
  gift_payments: { lastCharacters: string; amountMinor: string }[];
  store_credit_paid_minor: string;
  bought_cards: { code: string; amountMinor: string; issuedMs: string }[];
};

// $1 the org, catalog keys (CATALOG_CTES $2/$3 or CATALOG_CTES_SMALL $2..$9), and the order ($4 or $10, null on a page without one).
// Each subquery keeps the filter and order of the read it replaces: policies by title, settings rows by secret name (loadShopSettings),
// pixels by (created_at, id), gift card payments by (created_at, id), bought cards by (order_line_id, unit_index). Money is sent as text,
// so a bigint never passes through a JSON number.
const pageQuery = (ctes: SQL, orderParam: SQL) => sql`
  with ${ctes}
  select
    (select json_build_object('name', s.name, 'wide', s.brand_logo_url, 'square', s.brand_square_logo_url, 'contactEmail', s.contact_email)
      from base.cm__shops s where s.org_id = $1) as shop,
    coalesce((select json_agg(json_build_object('kind', p.kind, 'title', p.title, 'handle', p.handle) order by p.title)
      from base.cm__shop_policies p where p.org_id = $1), '[]') as policies,
    (select json_build_object('theme', c.theme) from base.cm__checkout_settings c where c.org_id = $1) as settings,
    (select json_build_object('checkoutEmailMarketingEnabled', ps.checkout_email_marketing_enabled) from base.cm__privacy_settings ps where ps.org_id = $1) as privacy,
    coalesce((select json_agg(d.host) from base.cm__domains d where d.org_id = $1 and d.verified), '[]') as domains,
    coalesce((select json_agg(json_build_object('settings', ss.settings, 'currency', s.currency, 'taxMode', s.tax_mode, 'secret',
        case when k.org_id is not null then json_build_object('name', k.name, 'keyId', k.key_id, 'ciphertext', k.ciphertext) end) order by k.name)
      from base.cm__shops s left join base.cm__shop_settings ss on ss.org_id = s.org_id left join base.cm__shop_secrets k on k.org_id = s.org_id
      where s.org_id = $1 and s.disabled_at is null), '[]') as settings_rows,
    (select json_build_object('blocks', b.blocks, 'version', b.version) from base.cm__checkout_blocks b where b.org_id = $1) as blocks,
    coalesce((select json_agg(json_build_object(
        'orgId', x.org_id, 'id', x.id, 'name', x.name, 'kind', x.kind, 'status', x.status, 'code', x.code, 'gtm', x.gtm, 'privacy', x.privacy,
        'allowedDomains', x.allowed_domains, 'cookieNames', x.cookie_names, 'version', x.version, 'createdAt', x.created_at, 'updatedAt', x.updated_at
      ) order by x.created_at, x.id)
      from base.cm__custom_pixels x where x.org_id = $1 and x.status = 'connected'), '[]') as pixels,
    json_build_object('items', coalesce((select json_agg(i) from items i), '[]'), 'images', coalesce((select json_agg(m) from images m), '[]')) as catalog,
    coalesce((select json_agg(json_build_object('lastCharacters', g.last_characters, 'amountMinor', t.amount_minor::text) order by t.created_at, t.id)
      from base.cm__payment_transactions t join base.cm__gift_cards g on g.org_id = t.org_id and g.id = t.gift_card_id
      where ${orderParam} is not null and t.org_id = $1 and t.order_id = ${orderParam} and t.provider = 'gift_card' and t.kind = 'sale' and t.status = 'succeeded'), '[]') as gift_payments,
    coalesce((select sum(t.amount_minor)
      from base.cm__payment_transactions t
      where ${orderParam} is not null and t.org_id = $1 and t.order_id = ${orderParam} and t.provider = 'store_credit' and t.kind = 'sale' and t.status = 'succeeded'), 0)::text as store_credit_paid_minor,
    coalesce((select json_agg(json_build_object('code', o.code, 'amountMinor', g.initial_minor::text,
        'issuedMs', floor(extract(epoch from o.created_at) * 1000)::bigint::text) order by o.order_line_id, o.unit_index)
      from base.cm__order_gift_cards o join base.cm__gift_cards g on g.org_id = o.org_id and g.id = o.gift_card_id
      where ${orderParam} is not null and o.org_id = $1 and o.order_id = ${orderParam}), '[]') as bought_cards`;

const pageRead = prepared<[orgId: string, variants: string[], products: string[], orderId: string | null], Row>(
  "checkout_page_shop", pageQuery(CATALOG_CTES, sql`$4::uuid`));
const pageReadSmall = prepared<[orgId: string, ...SmallUuidSlots, ...SmallUuidSlots, orderId: string | null], Row>(
  "checkout_page_shop_small", pageQuery(CATALOG_CTES_SMALL, sql`$10::uuid`));

export type PageShop = Awaited<ReturnType<typeof readPageShop>>;

/**
 * The page read for `orgId`, bound to it (as loadShopSettings binds its read: under row-level security an unbound read sees nothing). `lines` are the
 * page's lines (their thumbnails and catalog ids), `orderId` the order a thank-you page shows. `policy()` is the shop's host rule
 * (notifications/urls.ts urlPolicyFor) from the domains and settings read here; the settings are decoded on its first call only.
 */
export async function readPageShop(db: Db, orgId: string, opts: { lines?: { variantId: string | null; productId: string | null }[]; orderId?: string; urls?: ShopUrls } = {}) {
  const lines = opts.lines ?? [];
  const { variants, products } = catalogKeys(lines);
  const orderId = opts.orderId ?? null;
  const read = () => variants.length <= CATALOG_SMALL_LIMIT && products.length <= CATALOG_SMALL_LIMIT
    ? pageReadSmall(db, orgId, ...padUuidSlots(variants), ...padUuidSlots(products), orderId)
    : pageRead(db, orgId, variants, products, orderId);
  // Already bound to the shop (a read-only scope, withReadOnlyOrgTx): the statement joins it.
  const [row] = orgInScope() === orgId.toLowerCase() ? await read() : await withOrg(orgId, read);
  let policy: UrlPolicy | undefined;
  return {
    shop: row.shop,
    policies: row.policies,
    /** The stored theme, as cm__checkout_settings holds it (undefined: the shop has no row); storedTheme reads it. */
    theme: row.settings?.theme,
    privacy: row.privacy,
    blocks: row.blocks,
    pixels: row.pixels.map((p): PixelRow => ({ ...p, createdAt: new Date(p.createdAt), updatedAt: new Date(p.updatedAt) })),
    catalog: catalogOf(lines, variants.length ? row.catalog : null),
    giftPayments: row.gift_payments.map((g) => ({ lastCharacters: g.lastCharacters, amountMinor: BigInt(g.amountMinor) })),
    storeCreditPaidMinor: BigInt(row.store_credit_paid_minor),
    boughtCards: row.bought_cards.map((c) => ({ code: c.code, amountMinor: BigInt(c.amountMinor), issuedAt: new Date(Number(c.issuedMs)) })),
    policy: async (): Promise<UrlPolicy> => policy ??= urlPolicyFrom(row.domains, await settingsOf(db, orgId, row.settings_rows), opts.urls),
  };
}

/**
 * urlPolicyFor's `loadShopSettings(...).catch(() => null)`: settings that cannot be read (no enabled shop, a missing keyring) leave the media hosts out.
 * The shop's DEKs are read only when one of its secrets is sealed under one, bound to the shop as the page read is.
 */
async function settingsOf(db: Db, orgId: string, rows: ShopSettingsRow[]) {
  try {
    return shopSettingsFrom(db, orgId, rows, await shopDeksFor(db, orgId, sealedOf(rows)));
  } catch {
    return null;
  }
}
