// The reads that run before a request knows its shop: a credential or a verified host names it. Under forced row-level security the app role
// sees no tenant row until it knows the shop, so each of these calls a SECURITY DEFINER function (0749, 0801, 0840) that looks up
// exactly one key and returns the shop and only the columns the caller needs. Everything else about the credential is read afterwards, bound to
// that shop (withOrg). This module is the only place app code reads tenant tables with no shop bound.
import { sql } from "drizzle-orm";
import type { Queryable } from "./client.ts";

type Row = Record<string, unknown>;
const rows = async <T>(db: Queryable, query: ReturnType<typeof sql>): Promise<T[]> => (await db.execute(query)).rows as T[];
const orgOf = async (db: Queryable, query: ReturnType<typeof sql>): Promise<string | undefined> =>
  (await rows<{ org_id: string | null }>(db, query))[0]?.org_id ?? undefined;

/** The shop a verified custom domain names, and whether that shop is disabled. */
export async function domainShop(db: Queryable, host: string): Promise<{ orgId: string; disabledAt: Date | null } | undefined> {
  const [row] = await rows<{ org_id: string; disabled_at: Date | string | null }>(db, sql`select org_id, disabled_at from base.cm_preorg_domain(${host})`);
  return row && { orgId: row.org_id, disabledAt: row.disabled_at === null ? null : new Date(row.disabled_at) };
}

export type StorefrontTokenShop = {
  catalogVersion?: string;
  orgId: string; domainOrgId: string | null;
  publicUrl: string | null; storefrontOrigin: string | null; storefrontUrl: string | null; checkoutUrl: string | null;
};

/** The enabled shops (at most two) a Storefront token's SHA-256 belongs to, with the shop `host` names when it is verified, and the shop's public URLs. */
export async function storefrontTokenShops(db: Queryable, tokenSha256: string, host?: string, catalog = false): Promise<StorefrontTokenShop[]> {
  const lookup = catalog ? sql`base.cm_preorg_storefront_token_catalog` : sql`base.cm_preorg_storefront_token`;
  const found = await rows<Row>(db, sql`select * from ${lookup}(${tokenSha256}, ${host ?? null})`);
  return found.map((r) => ({
    ...(typeof r.catalog_version === "string" ? { catalogVersion: r.catalog_version } : {}),
    orgId: r.org_id as string, domainOrgId: (r.domain_org_id as string | null) ?? null,
    publicUrl: r.public_url as string | null, storefrontOrigin: r.storefront_origin as string | null,
    storefrontUrl: r.storefront_url as string | null, checkoutUrl: r.checkout_url as string | null,
  }));
}

/** The shop that has bound `host` as a custom domain, verified or not (db/0844): a new shop's permanent domain may not be it. */
export const domainOwnerOrg = (db: Queryable, host: string) => orgOf(db, sql`select base.cm_preorg_domain_owner(${host}) as org_id`);
/** The shop a Console (organization, store) pair is bound to (db/0849) and whether that binding is usable; undefined when the pair was never bound. */
export async function consoleBinding(db: Queryable, consoleOrgId: string, consoleStoreId: string): Promise<{ orgId: string; status: "active" | "revoked" | "shop_disabled" } | undefined> {
  const [row] = await rows<{ org_id: string; status: "active" | "revoked" | "shop_disabled" }>(db,
    sql`select org_id, status from base.cm_preorg_console_binding(${consoleOrgId}, ${consoleStoreId})`);
  return row && { orgId: row.org_id, status: row.status };
}

export async function stripeConnectAccount(db: Queryable, merchantRef: string, live: boolean) {
  const [row] = await rows<{
    org_id: string;
    account_id: string;
    merchant_account_id: string;
    auth_mode: "byok" | "connect_standard";
    retired_at: Date | string | null;
  }>(db, sql`select org_id, account_id, merchant_account_id, auth_mode, retired_at
    from base.cm_preorg_stripe_connect_account(${merchantRef}, ${live})`);
  if (!row) return undefined;
  return {
    orgId: row.org_id,
    accountId: row.account_id,
    merchantAccountId: row.merchant_account_id,
    authMode: row.auth_mode,
    retiredAt: row.retired_at === null ? null : new Date(row.retired_at),
  };
}

export async function preorgPayPalMerchant(db: Queryable, merchantRef: string, live: boolean) {
  const [row, second] = await rows<{
    org_id: string;
    account_id: string;
    merchant_account_id: string;
    auth_mode: "byok" | "oauth_partner";
    retired_at: Date | string | null;
  }>(db, sql`select org_id, account_id, merchant_account_id, auth_mode, retired_at
    from base.cm_preorg_paypal_merchant(${merchantRef}, ${live}) limit 2`);
  if (second) throw new Error("Ambiguous PayPal merchant");
  if (!row) return undefined;
  return {
    orgId: row.org_id,
    accountId: row.account_id,
    merchantAccountId: row.merchant_account_id,
    authMode: row.auth_mode,
    retiredAt: row.retired_at === null ? null : new Date(row.retired_at),
  };
}

/** The shop a managed shipping account belongs to (db/0870), for the platform webhook. A disconnected account still answers when it names one shop. */
export const shippingAccountOrg = (db: Queryable, provider: string, mode: "test" | "live", externalAccountId: string) =>
  orgOf(db, sql`select base.cm_preorg_shipping_account_org(${provider}, ${mode}, ${externalAccountId}) as org_id`);

/** The org a staff or agent key's SHA-256 belongs to. */
export const govKeyOrg = (db: Queryable, keySha256: string) => orgOf(db, sql`select base.cm_preorg_gov_key_org(${keySha256}) as org_id`);
/** The org of the app with this client id. */
export const appClientOrg = (db: Queryable, clientId: string) => orgOf(db, sql`select base.cm_preorg_app_client_org(${clientId}) as org_id`);
/** The org an app access token's SHA-256 belongs to. */
export const appTokenOrg = (db: Queryable, tokenSha256: string) => orgOf(db, sql`select base.cm_preorg_app_token_org(${tokenSha256}) as org_id`);
/** The org of the Customer Account client with this client id. */
export const customerClientOrg = (db: Queryable, clientId: string) => orgOf(db, sql`select base.cm_preorg_customer_client_org(${clientId}) as org_id`);
/** The org a Customer Account access token's SHA-256 belongs to. */
export const customerTokenOrg = (db: Queryable, accessSha256: string) => orgOf(db, sql`select base.cm_preorg_customer_token_org(${accessSha256}) as org_id`);

/** The orgs (at most two) of the cart a checkout link's token and key name, within `orgId` when a verified host named one. */
export async function cartOrgs(db: Queryable, token: string, keySha256: string, orgId?: string): Promise<string[]> {
  return (await rows<{ org_id: string }>(db, sql`select org_id from base.cm_preorg_cart_orgs(${token}, ${keySha256}, ${orgId ?? null}::uuid) as org_id`)).map((r) => r.org_id);
}

/** The orgs (at most two) of the checkout a Stripe Checkout session id names, within `orgId` when a verified host named one. */
export async function checkoutSessionOrgs(db: Queryable, sessionId: string, orgId?: string): Promise<string[]> {
  return (await rows<{ org_id: string }>(db, sql`select org_id from base.cm_preorg_checkout_session_orgs(${sessionId}, ${orgId ?? null}::uuid) as org_id`)).map((r) => r.org_id);
}

/** Resolve a checkout handle only when it names exactly one checkout in scope. */
export async function checkoutHandleOrg(db: Queryable, handle: string, orgId?: string): Promise<string | undefined> {
  const matches = await rows<{ org_id: string }>(db, sql`select org_id from base.cm_preorg_checkout_handle_orgs(${handle}, ${orgId ?? null}::uuid) as org_id`);
  return matches.length === 1 ? matches[0].org_id : undefined;
}
