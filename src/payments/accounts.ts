import { invalidatePaymentRoutes } from "./events.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { retainWebhookKey } from "../shop/shop-keys.ts";
import { WriteError } from "../admin/input.ts";
import { pgError } from "../checkout/db-errors.ts";
import { type createDb, type Queryable, type Tx, withTx } from "../db/client.ts";
import { paymentAccounts as accounts, paymentMerchantAccounts as merchants, shops, taxAccounts } from "../db/schema.ts";
import type { TaxProviderId } from "../tax/port.ts";
import { isLivePaymentsAllowed, type MerchantAccount, type PaymentAccount, type PaymentProviderId, type Route } from "./port.ts";

export async function requireSaleIndexes(db: Queryable, provider: PaymentProviderId) {
  if (provider !== "nmi" && provider !== "authorizenet" && provider !== "paypal") return;
  const result = await db.execute(sql`
    select count(*) = 2 as ready
    from (values ('payment'), ('session')) as expected(identity)
    join pg_catalog.pg_index i on i.indexrelid = to_regclass('base.cm__provider_sale_' || identity || '_once_w2')
    where i.indrelid = 'base.cm__payment_transactions'::regclass
      and i.indisvalid and i.indisready and i.indisunique
      and strpos(pg_get_indexdef(i.indexrelid), ' USING btree (org_id, provider, provider_account_id, merchant_account_id, provider_' || identity || '_id, kind)') > 0
      and pg_get_expr(i.indpred, i.indrelid, true) =
        $predicate$(provider <> ALL (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text, 'gift_card'::text, 'manual'::text])) AND kind = 'sale'::text AND status = 'succeeded'::text AND provider_$predicate$
        || identity || '_id IS NOT NULL'
  `);
  if (result.rows[0]?.ready !== true) throw new Error("Payment sale indexes are missing or invalid");
}

export async function registerPaymentAccount(
  db: Queryable, orgId: string,
  input: { paymentProvider: PaymentProviderId; merchantRef: string } &
    ({ live: false; accepting?: boolean } | { live: true; accepting?: false }),
): Promise<PaymentAccount> {
  const { paymentProvider, merchantRef, live, accepting = false } = input;
  if (!merchantRef || merchantRef !== merchantRef.trim()) throw new Error("Invalid merchant reference");
  if (live && accepting) throw new Error("Live accounts require verification before acceptance");
  if (accepting) await requireSaleIndexes(db, paymentProvider);
  const [row] = await db.insert(accounts).values({ orgId, id: randomUUIDv7(), paymentProvider, merchantRef, live, accepting }).returning();
  invalidatePaymentRoutes(orgId);
  return row;
}

export async function registerMerchantAccount(
  db: Queryable, orgId: string,
  input: { providerAccountId: string; externalRef: string; currency?: string; region?: string; isDefault?: boolean },
): Promise<MerchantAccount> {
  const { providerAccountId, externalRef, currency, region, isDefault } = input;
  const [parent] = await db.select().from(accounts).where(and(eq(accounts.orgId, orgId), eq(accounts.id, providerAccountId)));
  if (!parent || parent.retiredAt) throw new Error("Payment account unavailable");
  if (!externalRef || externalRef !== externalRef.trim() || ((parent.paymentProvider === "stripe" || parent.paymentProvider === "paypal") && externalRef !== parent.merchantRef)) {
    throw new Error("Invalid merchant account reference");
  }
  const [row] = await db.insert(merchants).values({
    orgId, id: randomUUIDv7(), paymentProvider: parent.paymentProvider, providerAccountId, externalRef,
    currency: currency?.toUpperCase(), region: region?.toUpperCase(), isDefault,
  }).returning();
  invalidatePaymentRoutes(orgId);
  return row;
}

export function listActivePaymentAccounts(db: Queryable, orgId: string): Promise<PaymentAccount[]> {
  return db.select().from(accounts).where(and(eq(accounts.orgId, orgId), isNull(accounts.retiredAt), eq(accounts.accepting, true)));
}

/** Select a route for a new checkout. Historical operations always use their persisted route. */
export async function resolveRoute(
  db: Queryable, orgId: string, provider: PaymentProviderId, currency?: string, region?: string, liveMode?: boolean,
): Promise<Route> {
  const candidates = await db.select({
    accountId: accounts.id, merchantAccountId: merchants.id, live: accounts.live,
    currency: merchants.currency, region: merchants.region, isDefault: merchants.isDefault,
    primary: shops.defaultPaymentAccountId, primaryProvider: shops.defaultPaymentProvider,
    wallet: shops.walletPaymentAccountId, walletProvider: shops.walletPaymentProvider,
  }).from(accounts)
    .innerJoin(shops, eq(shops.orgId, accounts.orgId))
    .innerJoin(merchants, and(eq(merchants.orgId, accounts.orgId), eq(merchants.providerAccountId, accounts.id)))
    .where(and(eq(accounts.orgId, orgId), eq(accounts.paymentProvider, provider),
      liveMode === undefined ? undefined : eq(accounts.live, liveMode),
      isNull(accounts.retiredAt), eq(accounts.accepting, true), eq(merchants.active, true)));

  return selectRoute(candidates, orgId, provider, currency, region);
}

export type RouteCandidate = {
  accountId: string; merchantAccountId: string; live: boolean; currency: string | null; region: string | null;
  isDefault: boolean; primary: string | null; primaryProvider: string | null; wallet: string | null; walletProvider: string | null;
};

export function selectRoute(candidates: RouteCandidate[], orgId: string, provider: PaymentProviderId, currency?: string, region?: string): Route {
  const matchesSetting = (configured: string | null, selected: string | undefined, isDefault: boolean) =>
    configured === null || (selected === undefined ? isDefault : configured === selected.toUpperCase());
  const matches = candidates.filter((row) =>
    (row.primaryProvider !== provider || row.primary === row.accountId) &&
    (row.walletProvider !== provider || row.wallet === row.accountId) &&
    matchesSetting(row.currency, currency, row.isDefault) && matchesSetting(row.region, region, row.isDefault));
  if (matches.length !== 1) throw new Error("Missing or ambiguous payment route");
  const { accountId, merchantAccountId, live } = matches[0];
  return Object.freeze({ orgId, paymentProvider: provider, accountId, merchantAccountId, live });
}

export async function retirePaymentAccount(db: Queryable, orgId: string, id: string) {
  const row = await db.transaction(async tx => {
    const [shop] = await tx.select({ disabledAt: shops.disabledAt }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
    const [retired] = await tx.update(accounts).set({ accepting: false, retiredAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(accounts.orgId, orgId), eq(accounts.id, id), isNull(accounts.retiredAt))).returning();
    if (!retired) throw new Error("No unretired payment account");
    const provider = retired.paymentProvider;
    if (shop && !shop.disabledAt && (provider === "nmi" || provider === "authorizenet")) {
      await retainWebhookKey(tx, orgId, provider, retired.id, retired.live);
    }
    return retired;
  });
  invalidatePaymentRoutes(orgId);
  return row;
}

/** Reuse the original principal, mode and child IDs. Live credentials need a fresh go-live check. */
export async function unretirePaymentAccount(db: Queryable, orgId: string, id: string) {
  try {
    const [retired] = await db.select({ provider: accounts.paymentProvider, live: accounts.live }).from(accounts)
      .where(and(eq(accounts.orgId, orgId), eq(accounts.id, id), eq(accounts.authMode, "byok"), isNotNull(accounts.retiredAt)));
    if (!retired) throw new Error("No retired payment account");
    if (!retired.live) await requireSaleIndexes(db, retired.provider);
    const [row] = await db.update(accounts).set({ accepting: sql`not ${accounts.live}`, retiredAt: null, updatedAt: sql`now()` })
      .where(and(eq(accounts.orgId, orgId), eq(accounts.id, id), eq(accounts.authMode, "byok"), isNotNull(accounts.retiredAt))).returning();
    if (!row) throw new Error("No retired payment account");
    invalidatePaymentRoutes(orgId);
    return row;
  } catch (error) {
    const pg = pgError(error);
    if (pg?.code === "23505" && pg.constraint === "cm_payment_active_connection") {
      throw new WriteError(409, "Another payment account is already connected for this provider and mode");
    }
    throw error;
  }
}

type VerifiedPrincipal = { liveAccountId: string; merchantRef: string };

/** Pass the principal verified with live credentials, webhooks and entitlements before opening this transaction. */
export async function goLiveSwitchAccount(
  db: ReturnType<typeof createDb>["db"], orgId: string, verified: VerifiedPrincipal,
  env: NodeJS.ProcessEnv = process.env,
) {
  await withTx(db, tx => switchAccount(tx, orgId, verified, env));
  invalidatePaymentRoutes(orgId);
}

async function switchAccount(
  tx: Tx, orgId: string, verified: VerifiedPrincipal, env: NodeJS.ProcessEnv,
) {
  const [shop] = await tx.select({
    primaryProvider: shops.defaultPaymentProvider,
    walletProvider: shops.walletPaymentProvider, walletId: shops.walletPaymentAccountId,
  }).from(shops)
    .where(eq(shops.orgId, orgId)).for("update");
  const [live] = await tx.select().from(accounts).where(and(
    eq(accounts.orgId, orgId), eq(accounts.id, verified.liveAccountId), eq(accounts.merchantRef, verified.merchantRef),
    eq(accounts.live, true), isNull(accounts.retiredAt),
  )).for("update");
  if (!shop || !live || live.authMode !== "byok" || !isLivePaymentsAllowed(live.paymentProvider, env)) throw new Error("Live payment account unavailable");
  if (shop.walletProvider !== live.paymentProvider && (shop.walletId || shop.walletProvider)) {
    if (!shop.walletId) throw new Error("Missing wallet account");
    const [wallet] = await tx.select({ paymentProvider: accounts.paymentProvider }).from(accounts)
      .innerJoin(merchants, and(eq(merchants.orgId, accounts.orgId), eq(merchants.providerAccountId, accounts.id)))
      .where(and(
        eq(accounts.orgId, orgId), eq(accounts.id, shop.walletId),
        eq(accounts.live, true), eq(accounts.accepting, true), isNull(accounts.retiredAt), eq(merchants.active, true),
      )).limit(1).for("update");
    if (!wallet || wallet.paymentProvider !== shop.walletProvider || !isLivePaymentsAllowed(wallet.paymentProvider, env)) {
      throw new Error("Live wallet account unavailable");
    }
  }
  const [child] = await tx.select({ id: merchants.id }).from(merchants).where(and(
    eq(merchants.orgId, orgId), eq(merchants.providerAccountId, live.id), eq(merchants.active, true),
    live.paymentProvider === "stripe" || live.paymentProvider === "paypal" ? eq(merchants.externalRef, live.merchantRef) : undefined,
  )).limit(1).for("update");
  if (!child) throw new Error("No active merchant account");
  await requireSaleIndexes(tx, live.paymentProvider);
  await tx.update(accounts).set({ accepting: true, updatedAt: sql`now()` })
    .where(and(eq(accounts.orgId, orgId), eq(accounts.id, live.id)));
  const switchPrimary = shop.primaryProvider === null || shop.primaryProvider === live.paymentProvider;
  const switchWallet = shop.walletProvider === live.paymentProvider;
  if (switchPrimary || switchWallet) {
    await tx.update(shops).set({
      defaultPaymentProvider: switchPrimary ? live.paymentProvider : undefined,
      defaultPaymentAccountId: switchPrimary ? live.id : undefined,
      walletPaymentAccountId: switchWallet ? live.id : undefined,
    }).where(eq(shops.orgId, orgId));
  }
  await tx.update(accounts).set({ retiredAt: sql`now()`, accepting: false, updatedAt: sql`now()` })
    .where(and(eq(accounts.orgId, orgId), eq(accounts.paymentProvider, live.paymentProvider),
      eq(accounts.live, false), isNull(accounts.retiredAt)));
}

export async function registerTaxAccount(
  db: Queryable, orgId: string, input: { taxProvider: TaxProviderId; accountRef: string; live?: boolean; active?: boolean },
) {
  const { taxProvider, accountRef, live, active } = input;
  const [row] = await db.insert(taxAccounts).values({ orgId, id: randomUUIDv7(), taxProvider, accountRef, live, active }).returning();
  return row;
}

export function listActiveTaxAccounts(db: Queryable, orgId: string) {
  return db.select().from(taxAccounts).where(and(eq(taxAccounts.orgId, orgId), isNull(taxAccounts.retiredAt), eq(taxAccounts.active, true)));
}
