// Two shops' worth of credentials for the eleven cm_preorg_* lookups of migrations 0749, 0801 and 0840, and those lookups as plain SQL, for the tests
// that check who may call them and what they answer (src/db/preorg.test.ts, scripts/lib/migrate-runtime-role.test.ts).
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import type pg from "pg";
import { createApp, installApp, issueToken } from "../apps/store.ts";
import { newCart, seedShop } from "../checkout/test-support.ts";
import { registerClient } from "../customer/clients.ts";
import { issueTokens } from "../customer/store.ts";
import { createKey } from "../governance/keys.ts";
import { type Db, withTx } from "./client.ts";
import { checkouts, customers } from "./schema.ts";

export const LOOKUP_CALLS = [
  "select base.cm_preorg_domain('a.shop.example')", "select base.cm_preorg_storefront_token('x', null)", "select base.cm_preorg_storefront_token_catalog('x', null)", "select base.cm_preorg_gov_key_org('x')",
  "select base.cm_preorg_app_client_org('x')", "select base.cm_preorg_app_token_org('x')", "select base.cm_preorg_customer_client_org('x')",
  "select base.cm_preorg_customer_token_org('x')", "select base.cm_preorg_cart_orgs('x', 'x', null)", "select base.cm_preorg_checkout_session_orgs('x', null)",
  "select base.cm_preorg_checkout_handle_orgs('x')",
  "select base.cm_preorg_domain_owner('a.shop.example')",
  "select * from base.cm_preorg_console_binding('org', 'store')",
  "select * from base.cm_preorg_stripe_connect_account('acct_test', false)",
  "select * from base.cm_preorg_paypal_merchant('seller_test', false)",
  "select base.cm_preorg_shipping_account_org('easypost_managed', 'test', 'user_test')",
  "select base.cm_reconcile_shop_order()", "select base.cm_gov_outcome_claim(gen_random_uuid(), now(), now(), 1, null)",
  "select base.cm_gov_outcome_claim_for_mode(gen_random_uuid(), now(), now(), 1, null, 'base')",
  "select base.cm_ops_health(null, now(), 15, 15, 5)",
];

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** One shop with every credential the eleven cm_preorg_* lookups take: a verified host, a Storefront token, a staff key, an app and its token, a
 * Customer Account client and token, a cart's link, a checkout handle and a Stripe Checkout session. */
export async function credentialedShop(admin: { db: Db; pool: pg.Pool }, label: string) {
  const shop = await seedShop(admin.db);
  const storefrontToken = randomBytes(32).toString("hex");
  const host = `${label}.shop.example`;
  await admin.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, $2, true)", [shop.orgId, host]);
  await admin.pool.query("update base.cm__shops set storefront_token_sha256 = $2 where org_id = $1", [shop.orgId, sha256(storefrontToken)]);
  await admin.pool.query("insert into base.cm__shop_settings(org_id, settings) values ($1, $2)", [shop.orgId, { "urls.publicUrl": `https://api.${host}` }]);
  const owner = await createKey(admin.db, { orgId: shop.orgId, kind: "person", role: "owner", display: `Owner ${label}` });
  const { made, appToken } = await withTx(admin.db, async (tx) => {
    const made = await createApp(tx, shop.orgId, { kind: "custom", title: `App ${label}`, scopes: ["read_products"] }, "test");
    const installed = await installApp(tx, shop.orgId, made.id, [], { display: `Owner ${label}`, keyId: owner.id }, { merge: false });
    return { made, appToken: installed.token?.token ?? (await issueToken(tx, shop.orgId, installed.installation.id, "offline")).token };
  });
  const client = await registerClient(admin.db, shop.orgId, { redirectUris: [`https://${host}/callback`], public: true });
  const customerId = randomUUIDv7();
  await admin.db.insert(customers).values({ orgId: shop.orgId, id: customerId, legacyId: 7001n, email: `${label}@example.com` });
  const issued = await withTx(admin.db, (tx) => issueTokens(tx, shop.orgId, customerId, client.clientId, new Date(), "openid email customer-account-api:full"));
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
  const checkoutHandle = randomBytes(32).toString("hex");
  const sessionId = `cs_test_${label}_${randomBytes(4).toString("hex")}`;
  await admin.db.insert(checkouts).values({ orgId: shop.orgId, id: randomUUIDv7(), cartId: cart.id, cartVersion: 1, currency: "CAD", subtotalMinor: 2000n,
    lines: [], expiresAt: new Date(Date.now() + 3600_000), stripeSessionId: sessionId, checkoutHandle });
  return { orgId: shop.orgId, host, storefrontToken, key: owner.key, clientId: made.clientId, appToken, customerClientId: client.clientId,
    accessToken: issued.accessToken, cart, sessionId, checkoutHandle };
}
export type Credentialed = Awaited<ReturnType<typeof credentialedShop>>;

/** The eleven lookups for one shop's credentials, each as the org ids (and any other column) it answers with: [] is nothing. */
export const LOOKUPS: Record<string, (c: Credentialed) => [string, unknown[]]> = {
  domain: (c) => ["select org_id, disabled_at from base.cm_preorg_domain($1)", [c.host]],
  storefront_token: (c) => ["select * from base.cm_preorg_storefront_token($1, null)", [sha256(c.storefrontToken)]],
  storefront_token_catalog: (c) => ["select * from base.cm_preorg_storefront_token_catalog($1, null)", [sha256(c.storefrontToken)]],
  gov_key_org: (c) => ["select base.cm_preorg_gov_key_org($1) as org_id", [sha256(c.key)]],
  app_client_org: (c) => ["select base.cm_preorg_app_client_org($1) as org_id", [c.clientId]],
  app_token_org: (c) => ["select base.cm_preorg_app_token_org($1) as org_id", [sha256(c.appToken)]],
  customer_client_org: (c) => ["select base.cm_preorg_customer_client_org($1) as org_id", [c.customerClientId]],
  customer_token_org: (c) => ["select base.cm_preorg_customer_token_org($1) as org_id", [sha256(c.accessToken)]],
  cart_orgs: (c) => ["select org_id from base.cm_preorg_cart_orgs($1, $2, null) as org_id", [c.cart.token, sha256(c.cart.key)]],
  checkout_handle_orgs: (c) => ["select org_id from base.cm_preorg_checkout_handle_orgs($1) as org_id", [c.checkoutHandle]],
  checkout_session_orgs: (c) => ["select org_id from base.cm_preorg_checkout_session_orgs($1, null) as org_id", [c.sessionId]],
};
export async function lookups(db: { pool: pg.Pool }, c: Credentialed): Promise<Record<string, unknown[]>> {
  const answers: Record<string, unknown[]> = {};
  for (const [name, call] of Object.entries(LOOKUPS)) {
    const { rows } = await db.pool.query(...call(c));
    answers[name] = rows.filter((r) => r.org_id !== null).map((r) => r.org_id);
  }
  return answers;
}
export const all = (orgId: string) => Object.fromEntries(Object.keys(LOOKUPS).map((name) => [name, [orgId]]));
export const none = () => Object.fromEntries(Object.keys(LOOKUPS).map((name) => [name, []]));
