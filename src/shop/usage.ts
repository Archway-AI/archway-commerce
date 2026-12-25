import { sql } from "drizzle-orm";
import type { Context } from "hono";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";

export type UsageWindow = { from: string; to: string };
export type ShopUsage = {
  orgId: string;
  handle: string | null;
  myshopifyDomain: string | null;
  active: boolean;
  orders: { count: number; gmvMinorByCurrency: Record<string, string> };
  outbox: { events: number; delivered: number };
  webhooks: { deliveries: number };
  apps: { installed: number; platform: number };
  /** Labels the platform paid for and bills the shop (db/0870, platform_consolidated). Absent when the window has none. */
  shippingLabels?: {
    purchasedCount: number; voidedCount: number; adjustmentCount: number;
    carrierCostMinor: Record<string, string>; platformFeeMinor: Record<string, string>; billedMinor: Record<string, string>;
  };
};

const ISO = /^\d{4}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/;
function instant(values: string[] | undefined): Date | null {
  if (values?.length !== 1 || !ISO.test(values[0])) return null;
  const date = new Date(values[0]);
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  // Date accepts invalid calendar days such as February 30 and moves them into the next month.
  const day = values[0].slice(0, 10);
  return new Date(day).toISOString().startsWith(day) ? date : null;
}

export async function readUsage(tx: Tx, { from, to }: UsageWindow, orgId?: string): Promise<ShopUsage[]> {
  const result = await tx.execute<ShopUsage & { shippingLabels: ShopUsage["shippingLabels"] | null }>(sql`
    select s.org_id as "orgId", s.handle, s.myshopify_domain as "myshopifyDomain", s.disabled_at is null as active,
      (select jsonb_build_object('count', coalesce(sum(n), 0), 'gmvMinorByCurrency', coalesce(jsonb_object_agg(currency, gmv), '{}'::jsonb))
        from (select currency, count(*) as n, sum(total_minor)::text as gmv
              from base.cm__orders where org_id = s.org_id and placed_at >= ${from} and placed_at < ${to}
              group by currency) per_currency) as orders,
      (select jsonb_build_object('events', count(*), 'delivered', count(delivered_at))
       from base.cm__outbox where org_id = s.org_id and created_at >= ${from} and created_at < ${to}) as outbox,
      (select jsonb_build_object('deliveries', count(*))
       from base.cm__webhook_deliveries where org_id = s.org_id and created_at >= ${from} and created_at < ${to}) as webhooks,
      (select jsonb_build_object('installed', count(*), 'platform', count(a.platform_app_id))
       from base.cm__app_installations i join base.cm__apps a on a.org_id = i.org_id and a.id = i.app_id
       where i.org_id = s.org_id and i.uninstalled_at is null) as apps,
      (select jsonb_build_object('purchasedCount', sum(purchased), 'voidedCount', sum(voided), 'adjustmentCount', sum(adjusted), 'carrierCostMinor', jsonb_object_agg(currency, cost),
          'platformFeeMinor', jsonb_object_agg(currency, fee), 'billedMinor', jsonb_object_agg(currency, billed))
        from (select currency, count(*) filter (where entry_type = 'purchase') as purchased, count(*) filter (where entry_type = 'void_refund') as voided, count(*) filter (where entry_type = 'carrier_adjustment') as adjusted,
                sum(carrier_cost_minor)::text as cost, sum(platform_fee_minor)::text as fee, sum(billed_minor)::text as billed
              from base.cm__shipping_label_ledger where org_id = s.org_id and billing_mode = 'platform_consolidated'
                and created_at >= ${from} and created_at < ${to}
              group by currency) per_currency
        having count(*) > 0) as "shippingLabels"
    from base.cm__shops s
    ${orgId ? sql`where s.org_id = ${orgId}` : sql``}
    order by s.org_id`);
  return result.rows.map(({ shippingLabels, ...shop }) => ({ ...shop, ...(shippingLabels && { shippingLabels }) }));
}

async function usageSnapshot(tx: Tx, window: UsageWindow) {
  const { rows } = await tx.execute<{ scoped: boolean }>(sql`select row_security_active('base.cm__orders')
    or row_security_active('base.cm__shipping_label_ledger') as scoped`);
  if (!rows[0].scoped) return readUsage(tx, window);

  // The shop directory is global. A restricted role can read the tenant facts only while bound to that shop.
  const directory = await tx.select({ orgId: shops.orgId }).from(shops).orderBy(shops.orgId);
  const result: ShopUsage[] = [];
  for (const { orgId } of directory) {
    await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
    result.push(...await readUsage(tx, window, orgId));
  }
  return result;
}

export function usageHandler(db: Db) {
  return async (c: Context) => {
    const from = instant(c.req.queries("from"));
    const to = instant(c.req.queries("to"));
    if (!from || !to || from >= to || to.getTime() - from.getTime() > 31 * 86_400_000) {
      return c.json({ error: "Use ISO dates or zoned times with from before to and a maximum window of 31 days." }, 400);
    }
    const window = { from: from.toISOString(), to: to.toISOString() };
    const shops = await withTx(db, tx => usageSnapshot(tx, window), { accessMode: "read only", isolationLevel: "repeatable read" });
    const digest = `sha256:${paramsDigest({ window, shops })}`;
    return c.json({ schema: "archway.commerce.usage.v1", window, generatedAt: new Date().toISOString(), shops, digest });
  };
}
