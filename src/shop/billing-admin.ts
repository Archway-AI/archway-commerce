// GET /admin/v1/orgs/:orgId/billing: what the shop's plan, bills and partner costs are made of, read from the engine's own records (Settings > Plan,
// Billing, Partner billing). Owner-only: an owner's person key, or the shared admin token bound to this shop. Never a secret and never a card.
//   usage         the shop's orders, GMV, outbox events, webhook deliveries and installed apps over the last 30 days and all time (src/shop/usage.ts)
//   shipping      the managed Archway Shipping account (billing mode, markup, wallet) and what its labels cost and were billed, per currency
//   processingFees the Stripe fees on the shop's balance transactions, per currency
//   platformApps  the platform apps the shop has installed
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { withTx } from "../db/client.ts";
import type { Tx } from "../db/client.ts";
import { credentialOf } from "../governance/auth.ts";
import { isOwnerPerson } from "../governance/port.ts";
import { readUsage } from "./usage.ts";
import type { ShopUsage } from "./usage.ts";

const DAY = 86_400_000;
const EPOCH = "1970-01-01T00:00:00.000Z";

type Money = Record<string, string>;
type ShippingBilling = {
  account: { billingMode: string; markupBps: number; status: string; mode: string; walletFunded: boolean; walletMethodPriority: string | null } | null;
  labels: { labelCount: number; voidedCount: number; carrierCostMinor: Money; platformFeeMinor: Money; billedMinor: Money };
};

async function shippingBilling(tx: Tx, orgId: string): Promise<ShippingBilling> {
  const { rows: [account] } = await tx.execute<{ billingMode: string; markupBps: number; status: string; mode: string; walletFunded: boolean; walletMethodPriority: string | null }>(sql`
    select billing_mode as "billingMode", markup_bps as "markupBps", status, mode, wallet_funded_at is not null as "walletFunded", wallet_method_priority as "walletMethodPriority"
    from base.cm__shipping_accounts where org_id = ${orgId} and status <> 'disconnected' order by created_at desc limit 1`);
  const { rows } = await tx.execute<{ currency: string; purchased: number; voided: number; cost: string; fee: string; billed: string }>(sql`
    select currency, count(*) filter (where entry_type = 'purchase')::int as purchased, count(*) filter (where entry_type = 'void_refund')::int as voided,
      sum(carrier_cost_minor)::text as cost, sum(platform_fee_minor)::text as fee, sum(billed_minor)::text as billed
    from base.cm__shipping_label_ledger where org_id = ${orgId} group by currency order by currency`);
  return {
    account: account ?? null,
    labels: {
      labelCount: rows.reduce((n, r) => n + r.purchased, 0),
      voidedCount: rows.reduce((n, r) => n + r.voided, 0),
      carrierCostMinor: Object.fromEntries(rows.map((r) => [r.currency, r.cost])),
      platformFeeMinor: Object.fromEntries(rows.map((r) => [r.currency, r.fee])),
      billedMinor: Object.fromEntries(rows.map((r) => [r.currency, r.billed])),
    },
  };
}

async function processingFees(tx: Tx, orgId: string, since: string) {
  const { rows } = await tx.execute<{ currency: string; transactions: number; grossMinor: string; feeMinor: string; recentFeeMinor: string }>(sql`
    select currency::text as currency, count(*)::int as transactions, sum(amount_minor)::text as "grossMinor", sum(fee_minor)::text as "feeMinor",
      coalesce(sum(fee_minor) filter (where stripe_created_at >= ${since}), 0)::text as "recentFeeMinor"
    from base.cm__balance_transactions where org_id = ${orgId} and fee_minor <> 0 group by currency order by currency`);
  return { provider: "stripe", byCurrency: rows };
}

async function platformApps(tx: Tx, orgId: string) {
  const { rows } = await tx.execute<{ id: string; title: string; handle: string; installedAt: string }>(sql`
    select a.id, a.title, a.handle, i.installed_at as "installedAt"
    from base.cm__app_installations i join base.cm__apps a on a.org_id = i.org_id and a.id = i.app_id
    where i.org_id = ${orgId} and i.uninstalled_at is null and a.platform_app_id is not null order by a.title, a.id`);
  return rows;
}

export async function readBilling(db: Parameters<typeof withTx>[0], orgId: string, now = new Date()) {
  const to = new Date(now.getTime() + 1000).toISOString();
  const since = new Date(now.getTime() - 30 * DAY).toISOString();
  return withTx(db, async (tx) => {
    const [recent] = await readUsage(tx, { from: since, to }, orgId);
    const [allTime] = await readUsage(tx, { from: EPOCH, to }, orgId);
    const pick = ({ orders, outbox, webhooks, apps }: ShopUsage) => ({ orders, outbox, webhooks, apps });
    return {
      schema: "archway.commerce.billing.v1",
      generatedAt: now.toISOString(),
      usage: recent && allTime ? { window: { from: since, to }, last30Days: pick(recent), allTime: pick(allTime) } : null,
      shipping: await shippingBilling(tx, orgId),
      processingFees: await processingFees(tx, orgId, since),
      platformApps: await platformApps(tx, orgId),
    };
  }, { orgId, accessMode: "read only", isolationLevel: "repeatable read" });
}

export function registerBillingRoutes(app: Hono, kit: AdminKit): void {
  app.get(`${kit.org}/billing`, async (c, next) => {
    const { actor, sharedToken } = credentialOf(c);
    if ((!sharedToken && !isOwnerPerson(actor)) || actor.orgId?.toLowerCase() !== c.req.param("orgId")?.toLowerCase()) {
      return c.json({ error: "Billing is the owner's: use an owner's key" }, 403);
    }
    return next();
  }, kit.read((db, orgId) => readBilling(db, orgId)));
}
