import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { loadShopSettings, withShopSettings } from "../shop/settings.ts";
import { paymentsFor, byokPaymentsFor } from "../shop/payments.ts";
import { prepareCheckout } from "../checkout/start.ts";
import { checkoutDepsFor } from "../checkout/config.ts";
import { checkoutPage } from "../checkout/checkout-page.ts";
import { adminRoutes } from "../admin/routes.ts";
import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { signPayload, type StripePort } from "../checkout/stripe.ts";
import { disputes, outbox, paymentAccounts, paymentMerchantAccounts, providerEvents, shopSecrets, providerFinanceState, shops, shopSettingsRows } from "../db/schema.ts";
import { createShopApp } from "../server.ts";
import { readPayments } from "../shop/payments-admin.ts";
import { sealSecret } from "../shop/secrets.ts";
import { reconcileConnectPaymentMethodDomains } from "./connect-domains.ts";
import { newCart, seedShop, stripeEvent, testDatabase, WEBHOOK_SECRET } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { insertOrder } from "../money/ledger-test-support.ts";
import { goLiveSwitchAccount, registerMerchantAccount, registerPaymentAccount, resolveRoute, unretirePaymentAccount } from "./accounts.ts";
import { connectEnabled } from "./stripe-connect-config.ts";

const origin = "https://admin.example.org";
const env = {
  ARCHWAY_STRIPE_CONNECT_ENABLED: "1", STRIPE_CONNECT_REDIRECT_URI: origin + "/payments",
  STRIPE_CONNECT_TEST_CLIENT_ID: "ca_test", STRIPE_CONNECT_LIVE_CLIENT_ID: "ca_live",
  STRIPE_PLATFORM_TEST_SECRET_KEY: "sk_test_platform", STRIPE_PLATFORM_LIVE_SECRET_KEY: "sk_live_platform",
  ARCHWAY_ALLOW_LIVE_PAYMENTS: "1",
};
const body = { live: false, returnOrigin: origin };

async function setup(t: TestContext) {
  const { admin: { pool, db }, app } = await restrictedTestDatabase(t, "connect");
  const shop = await seedShop(db);
  const { orgId } = shop;
  const other = await seedShop(db);
  const owner = testKey(orgId);
  const second = testKey("second");
  const stranger = testKey(other.orgId);
  await seedKey(db, orgId, owner);
  await seedKey(db, orgId, second);
  await seedKey(db, other.orgId, stranger);
  const provider = { id: "acct_Merchant", charges: true, tokens: 0, revoked: 0, uncertain: false, wrongMode: false, live: false };
  const admin = adminRoutes(app.db, {
    token: "shared", tokenOrgId: orgId, tokenWrites: true,
    connect: { env, oauth: secret => {
      assert.equal(secret, provider.live ? env.STRIPE_PLATFORM_LIVE_SECRET_KEY : env.STRIPE_PLATFORM_TEST_SECRET_KEY);
      let exchanged = false;
      return {
        async token(input) {
          assert.deepEqual(input, { grant_type: "authorization_code", code: "single-use-code" });
          assert.equal(exchanged, false);
          const result = await pool.query("select consumed_at from base.cm__stripe_connect_states order by created_at desc limit 1");
          assert.ok(result.rows[0].consumed_at);
          exchanged = true;
          provider.tokens++;
          return { livemode: provider.wrongMode ? !provider.live : provider.live, stripe_user_id: provider.id, access_token: "never-saved", refresh_token: "never-saved" };
        },
        async retrieve(id, options) {
          if (!exchanged) {
            const result = await pool.query("select 1 from base.cm__payment_accounts where merchant_ref=$1 and retired_at is null and auth_mode='connect_standard'", [id]);
            assert.equal(result.rowCount, 1);
          }
          assert.equal(id, provider.id);
          assert.deepEqual(options, { stripeAccount: id });
          return { id, charges_enabled: provider.charges, payouts_enabled: false, details_submitted: true };
        },
        async deauthorize(input) {
          assert.deepEqual(input, { client_id: provider.live ? "ca_live" : "ca_test", stripe_user_id: provider.id });
          const result = await pool.query("select accepting, retired_at from base.cm__payment_accounts where merchant_ref=$1 and auth_mode='connect_standard'", [provider.id]);
          if (!result.rowCount || result.rows[0].retired_at) provider.revoked++;
          else assert.deepEqual(result.rows, [{ accepting: false, retired_at: null }]);
          if (provider.uncertain) throw new Error("unknown");
          return { stripe_user_id: provider.id };
        },
      };
    } },
  });
  const post = async (action: string, payload: object, expected: number, key = owner, idem: string = randomUUID()) => {
    const response = await admin.request(`/admin/v1/orgs/${key === stranger ? other.orgId : orgId}/payments/stripe-connect/${action}`, {
      method: "POST", headers: { authorization: "Bearer " + key, ...(idem ? { "Idempotency-Key": idem } : {}) }, body: JSON.stringify(payload),
    });
    const result = await response.json();
    assert.equal(response.status, expected, action + " " + JSON.stringify(result));
    return result;
  };
  const begin = async (key = owner) => {
    const payload = { ...body, live: provider.live };
    const { state, nonce, authorizeUrl, expiresAt } = await post("start", payload, 200, key);
    assert.ok(state && nonce && nonce !== state);
    const redirect = new URL(authorizeUrl);
    assert.equal(redirect.origin, "https://connect.stripe.com");
    assert.equal(redirect.searchParams.get("state"), state);
    assert.equal(redirect.searchParams.get("scope"), "read_write");
    assert.equal(redirect.searchParams.get("redirect_uri"), env.STRIPE_CONNECT_REDIRECT_URI);
    assert.equal(redirect.searchParams.get("client_id"), provider.live ? "ca_live" : "ca_test");
    assert.ok(Date.parse(expiresAt) > Date.now() + 14 * 60_000);
    return { ...payload, state, nonce, code: "single-use-code" };
  };
  return { db, pool, app, shop, orgId, other, provider, second, stranger, owner, post, begin };
}

test("V-W4-CON1 rejects disabled, mixed and incomplete mode credentials", () => {
  assert.equal(connectEnabled(false, env), true);
  assert.equal(connectEnabled(true, { ...env, ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" }), false);
  assert.equal(connectEnabled(false, { ...env, ARCHWAY_STRIPE_CONNECT_ENABLED: "true" }), false);
  assert.equal(connectEnabled(true, { ...env, STRIPE_PLATFORM_LIVE_SECRET_KEY: "" }), false);
  assert.equal(connectEnabled(true, { ...env, STRIPE_CONNECT_LIVE_CLIENT_ID: env.STRIPE_CONNECT_TEST_CLIENT_ID }), false);
  assert.equal(connectEnabled(false, { ...env, STRIPE_PLATFORM_TEST_SECRET_KEY: env.STRIPE_PLATFORM_LIVE_SECRET_KEY }), false);
  assert.equal(connectEnabled(false, { ...env, STRIPE_CONNECT_REDIRECT_URI: "http://localhost" }), false);
});

test("V-W4-CON1 governed OAuth consumes hashed, org-isolated state before exchange, suspends, disconnects and reconnects", async t => {
  const { pool, app, provider, post, begin, second, stranger, owner, orgId, other } = await setup(t);
  await post("start", body, 403, "shared");
  await post("start", body, 400, owner, "");
  await post("start", { ...body, live: "false" }, 400);
  await post("start", { ...body, returnOrigin: origin + ".evil.example" }, 403);
  const first = await begin();
  const states = await withOrg(orgId, () => app.pool.query("select * from base.cm__stripe_connect_states"));
  assert.equal(states.rowCount, 1);
  assert.equal(states.rows[0].state_sha256, createHash("sha256").update(first.state).digest("hex"));
  assert.equal(states.rows[0].nonce_sha256, createHash("sha256").update(first.nonce).digest("hex"));
  assert.equal((await withOrg(other.orgId, () => app.pool.query("select * from base.cm__stripe_connect_states"))).rowCount, 0);
  await post("complete", first, 409, second);
  await post("complete", first, 409, stranger);
  await post("complete", { ...first, live: true }, 409);
  await post("complete", { ...first, nonce: "wrong" }, 409);
  await post("complete", { ...first, returnOrigin: "https://wrong.example" }, 403);
  await pool.query("update base.cm__stripe_connect_states set expires_at=now()");
  await post("complete", first, 409);
  assert.equal(provider.tokens, 0);
  provider.wrongMode = true;
  const failed = await begin();
  await post("complete", failed, 409);
  provider.wrongMode = false;
  await post("complete", failed, 409);
  const next = await begin();
  const key = randomUUID();
  const account = await post("complete", next, 200, owner, key);
  assert.deepEqual(await post("complete", next, 200, owner, key), account);
  await post("complete", next, 409);
  assert.equal(provider.tokens, 2);
  const route = await withOrg(orgId, () => resolveRoute(app.db, orgId, "stripe"));
  assert.equal(route.accountId, account.accountId);
  const records = await pool.query("select * from base.cm__gov_requests where org_id=$1", [orgId]);
  for (const value of [next.state, next.nonce, next.code, "never-saved"]) assert.ok(!JSON.stringify(records.rows).includes(value));
  provider.uncertain = true;
  const retry = randomUUID();
  await post("disconnect", { live: false }, 503, owner, retry);
  provider.uncertain = false;
  const disconnected = await post("disconnect", { live: false }, 200, owner, retry);
  assert.ok(disconnected.warning);
  assert.deepEqual(await post("disconnect", { live: false }, 200, owner, retry), disconnected);
  await assert.rejects(withOrg(orgId, () => unretirePaymentAccount(app.db, orgId, route.accountId)), /No retired payment account/);
  await post("complete", await begin(stranger), 409, stranger);
  assert.deepEqual(await post("complete", await begin(), 200), account);
  assert.deepEqual(await withOrg(orgId, () => resolveRoute(app.db, orgId, "stripe")), route);
  const row = (await pool.query("select * from base.cm__payment_accounts where id=$1", [route.accountId])).rows[0];
  assert.ok(row.accepting && row.last_disconnected_at && !row.retired_at && row.details_submitted && row.capabilities_synced_at);
  assert.equal(row.payouts_enabled, false);
  assert.equal((await pool.query("select * from base.cm__outbox where topic='payments/account_disconnected'")).rowCount, 1);
});

test("V-W4-CON1 live switch refuses conversion, disabled charges and incomplete backfill before moving both pointers", async t => {
  const { db, pool, orgId, provider, post, begin, other, shop: originalShop } = await setup(t);
  provider.live = true;
  const old = await registerPaymentAccount(db, orgId, { paymentProvider: "stripe", live: true, merchantRef: "acct_Old" });
  const child = await registerMerchantAccount(db, orgId, { providerAccountId: old.id, externalRef: old.merchantRef });
  await pool.query("update base.cm__payment_accounts set accepting=true where id=$1", [old.id]);
  await pool.query(`update base.cm__shops set stripe_account_id=$1, default_payment_provider='stripe', wallet_payment_provider='stripe',
    default_payment_account_id=$2, wallet_payment_account_id=$2 where org_id=$3`, [old.merchantRef, old.id, orgId]);
  provider.id = old.merchantRef;
  await post("complete", await begin(), 409);
  provider.id = "acct_New";
  provider.charges = false;
  await post("complete", await begin(), 409);
  provider.charges = true;
  const { orderId } = await insertOrder(pool, { orgId, lines: [] });
  await post("complete", await begin(), 409);
  assert.equal((await resolveRoute(db, orgId, "stripe")).accountId, old.id);
  await pool.query("update base.cm__orders set payment_provider='stripe',provider_account_id=$1,merchant_account_id=$2 where id=$3", [old.id, child.id, orderId]);
  const cart = await newCart(originalShop, [{ variant: originalShop.A, quantity: 1 }]);
  await pool.query(`insert into base.cm__checkouts
    (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at, stripe_session_id)
    values ($1, gen_random_uuid(), $2, 1, 'CAD', 2000, '[]', now() + interval '1 hour', 'cs_legacy')`, [orgId, cart.id]);
  await post("complete", await begin(), 409);
  await pool.query("update base.cm__checkouts set payment_provider='stripe',provider_account_id=$1,merchant_account_id=$2 where cart_id=$3", [old.id, child.id, cart.id]);
  await registerPaymentAccount(db, other.orgId, { paymentProvider: "stripe", live: true, merchantRef: "acct_Reserved" });
  provider.id = "acct_Reserved";
  await post("complete", await begin(), 409);
  assert.equal((await resolveRoute(db, orgId, "stripe")).accountId, old.id);
  assert.equal(provider.revoked, 5);
  provider.id = "acct_New";
  const { accountId } = await post("complete", await begin(), 200);
  const shop = (await pool.query("select * from base.cm__shops where org_id=$1", [orgId])).rows[0];
  assert.equal(shop.default_payment_account_id, accountId);
  assert.equal(shop.wallet_payment_account_id, accountId);
  assert.equal(shop.stripe_account_id, provider.id);
  assert.equal((await resolveRoute(db, orgId, "stripe")).accountId, accountId);
  const retired = (await pool.query("select * from base.cm__payment_accounts where id=$1", [old.id])).rows[0];
  assert.ok(!retired.accepting && retired.retired_at);
  assert.equal(retired.auth_mode, "byok");
  assert.equal((await pool.query("select provider_account_id from base.cm__orders where id=$1", [orderId])).rows[0].provider_account_id, old.id);
});

const shared = "whsec_shared_test_fixture";
const testSecret = "whsec_split_test_fixture";
const liveSecret = "whsec_split_live_fixture";
const now = Math.floor(Date.now() / 1000);

async function fixture(t: TestContext) {
  const { admin: { db, pool }, app, role } = await restrictedTestDatabase(t, "connecthooks");
  const { orgId } = await seedShop(db);
  const env: NodeJS.ProcessEnv = {
    ARCHWAY_STRIPE_CONNECT_ENABLED: "1", ARCHWAY_ALLOW_LIVE_PAYMENTS: "1",
    STRIPE_CONNECT_WEBHOOK_SECRET: shared, STRIPE_CONNECT_TEST_WEBHOOK_SECRET: testSecret, STRIPE_CONNECT_LIVE_WEBHOOK_SECRET: liveSecret,
    STRIPE_CONNECT_TEST_CLIENT_ID: "ca_test", STRIPE_CONNECT_LIVE_CLIENT_ID: "ca_live",
    STRIPE_PLATFORM_TEST_SECRET_KEY: "sk_test_fixture", STRIPE_PLATFORM_LIVE_SECRET_KEY: "sk_live_fixture",
    STRIPE_CONNECT_REDIRECT_URI: "https://admin.example.org/callback",
  };
  const server = await createShopApp(app.db, { env, forShop() {} });
  const post = (event: unknown, secret = shared, path = "connect", tamper = false) => {
    const body = JSON.stringify(event);
    return server.request(`/webhooks/stripe/${path}`, {
      method: "POST", body: body + (tamper ? " " : ""), headers: { "stripe-signature": signPayload(body, secret) },
    });
  };
  async function account(merchantRef: string, live: boolean, authMode: "byok" | "connect_standard" = "connect_standard", retired = false) {
    const id = randomUUID(), child = randomUUID();
    await db.insert(paymentAccounts).values({ orgId, id, merchantRef, live, authMode, paymentProvider: "stripe",
      chargesEnabled: true, accepting: !retired, retiredAt: retired ? new Date() : null });
    await db.insert(paymentMerchantAccounts).values({ orgId, id: child, providerAccountId: id, externalRef: merchantRef, paymentProvider: "stripe", isDefault: true });
    const read = async () => (await db.select().from(paymentAccounts).where(eq(paymentAccounts.id, id)))[0];
    const order = async (intent: string) => {
      const { orderId } = await insertOrder(pool, { orgId, lines: [] });
      await pool.query(`update base.cm__orders set stripe_payment_intent_id=$3, provider_payment_id=$3,
        payment_provider='stripe', provider_account_id=$4, merchant_account_id=$5 where org_id=$1 and id=$2`, [orgId, orderId, intent, id, child]);
      return orderId;
    };
    return { id, child, read, order };
  }
  return { db, pool, orgId, env, post, account, role };
}

const update = (account: string, livemode = false, enabled = false, created = now) => ({
  ...stripeEvent("account.updated", { id: account, object: "account", charges_enabled: enabled, payouts_enabled: false, details_submitted: true }),
  account, livemode, created,
});
const ignored = { received: true, receipt: "ignored" };
const processed = { received: true, receipt: "processed" };

test("V-W4-CON2 verifies exact bytes and endpoint secrets before resolving the signed account and mode", async t => {
  const { db, env, account, post } = await fixture(t);
  const sandbox = await account("acct_Shared", false);
  const live = await account("acct_Shared", true);
  const event = update("acct_Shared");
  const production = { ...event, livemode: true };
  assert.equal((await post(event, shared, "connect", true)).status, 400);
  assert.equal((await post({ ...event, livemode: undefined })).status, 400);
  assert.equal((await post({ ...event, livemode: "false" })).status, 400);
  assert.equal((await post(event, liveSecret, "connect/test")).status, 400);
  assert.equal((await post(event, shared, "connect/test")).status, 400);
  assert.equal((await post(event, testSecret, "connect/live")).status, 400);
  assert.equal((await post(event, testSecret)).status, 400);
  assert.deepEqual(await (await post(event, liveSecret, "connect/live")).json(), ignored);
  assert.deepEqual(await (await post(production, testSecret, "connect/test")).json(), ignored);
  for (const value of [undefined, "bad", "acct_unknown"]) assert.deepEqual(await (await post({ ...event, account: value })).json(), ignored);
  env.ARCHWAY_STRIPE_CONNECT_ENABLED = "0";
  assert.deepEqual(await (await post(event)).json(), ignored);
  env.ARCHWAY_STRIPE_CONNECT_ENABLED = "1";
  env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "0";
  assert.deepEqual(await (await post(production)).json(), ignored);
  assert.deepEqual(await db.select().from(providerEvents), []);
  env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "1";
  assert.deepEqual(await (await post(event)).json(), processed);
  assert.equal((await sandbox.read()).accepting, false);
  assert.equal((await live.read()).accepting, true);
  assert.deepEqual(await (await post(production)).json(), processed);
  assert.equal((await live.read()).accepting, false);
  assert.deepEqual(await (await post(event, testSecret, "connect/test")).json(), { received: true, receipt: "duplicate" });
  assert.deepEqual(await (await post(production, liveSecret, "connect/live")).json(), { received: true, receipt: "duplicate" });
  assert.equal((await db.select().from(providerEvents)).length, 2);
});

test("V-W4-CON3 suspends once, refuses stale capability changes and retires without reactivation", async t => {
  const { db, account, post } = await fixture(t);
  const route = await account("acct_One", false);
  await db.update(paymentAccounts).set({ capabilitiesSyncedAt: new Date(now * 1000 + 800) }).where(eq(paymentAccounts.id, route.id));
  await Promise.all([post(update("acct_One")), post(update("acct_One"))]);
  assert.deepEqual(await (await post(update("acct_One", false, true, now - 1))).json(), ignored);
  const suspended = await route.read();
  assert.deepEqual([suspended.accepting, suspended.chargesEnabled, suspended.payoutsEnabled, suspended.detailsSubmitted], [false, false, false, true]);
  assert.equal(suspended.capabilitiesSyncedAt?.getTime(), now * 1000);
  assert.deepEqual(await (await post(update("acct_One", false, true, now + 1))).json(), processed);
  assert.equal((await route.read()).accepting, false);
  const disconnect = { ...stripeEvent("account.application.deauthorized", { id: "ca_test", object: "application" }), account: "acct_One" };
  assert.deepEqual(await (await post(disconnect)).json(), processed);
  const retired = await route.read();
  assert.ok(retired.retiredAt);
  assert.deepEqual(retired.lastDisconnectedAt, retired.retiredAt);
  await post(disconnect);
  await post(update("acct_One", false, true, now + 2));
  assert.deepEqual(await route.read(), retired);
  const topics = (await db.select().from(outbox)).map(row => row.topic).filter(name => name.startsWith("payments/")).sort();
  assert.deepEqual(topics, ["payments/account_disconnected", "payments/account_suspended"]);
});

test("V-W4-CON2 retired BYOK and Connect disputes follow the original route only", async t => {
  const { db, orgId, account, post, pool } = await fixture(t);
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previous;
  });
  for (const [name, value] of [["stripe.webhookSecret", WEBHOOK_SECRET], ["stripe.secretKey", "sk_live_" + randomUUID()]]) {
    const { keyId, ciphertext } = sealSecret(orgId, name, value, randomUUID());
    await db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
  }
  const byok = await account("acct_Old", true, "byok", true);
  const retired = await account("acct_Former", true, "connect_standard", true);
  const current = await account("acct_Current", true);
  await pool.query("update base.cm__shops set stripe_account_id='acct_Current', default_payment_provider='stripe', default_payment_account_id=$2 where org_id=$1", [orgId, current.id]);
  const settings = await loadShopSettings(db, orgId);
  withShopSettings(orgId, settings, () => {
    const payments = paymentsFor(orgId, env);
    const original = { accountId: byok.id, merchantAccountId: byok.child, live: true, orgId, paymentProvider: "stripe" as const };
    assert.equal(payments.stripeAccount, "acct_Current");
    assert.equal(payments.stripe?.forRoute?.(original), byokPaymentsFor(orgId, env).stripe);
    assert.throws(() => payments.stripe?.forRoute?.({ ...original, merchantAccountId: current.child }));
    assert.equal(paymentsFor(orgId, { ...env, ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" }).stripe, undefined);
  });
  const dispute = (name: string) => ({ ...stripeEvent("charge.dispute.created", {
    id: `dp_${name}`, object: "dispute", payment_intent: `pi_${name}`, amount: 100, currency: "eur", status: "needs_response",
  }), livemode: true });
  await byok.order("pi_old");
  await retired.order("pi_former");
  const old = dispute("old");
  assert.deepEqual(await (await post({ ...old, account: "acct_Old" })).json(), ignored);
  assert.equal((await post({ ...old, account: "acct_Current" }, WEBHOOK_SECRET, orgId)).status, 401);
  assert.deepEqual(await (await post(old, WEBHOOK_SECRET, orgId)).json(), processed);
  const former = { ...dispute("former"), account: "acct_Former" };
  assert.deepEqual(await (await post({ ...former, account: "acct_Current" })).json(), ignored);
  assert.deepEqual(await (await post({ ...dispute("unrelated"), account: "acct_Former" })).json(), ignored);
  assert.deepEqual(await (await post(former)).json(), processed);
  assert.deepEqual(await (await post(former)).json(), { received: true, receipt: "duplicate" });
  const rows = await db.select().from(disputes).orderBy(disputes.providerDisputeId);
  assert.deepEqual(rows.map(row => [row.providerDisputeId, row.providerAccountId, row.merchantAccountId]),
    [["dp_former", retired.id, retired.child], ["dp_old", byok.id, byok.child]]);
});

test("V-W4-CON2 lookup and persistence failures retry without partial writes", async t => {
  const { db, pool, post, account, role } = await fixture(t);
  const { read } = await account("acct_Retry", false);
  const event = update("acct_Retry");
  await pool.query(`revoke insert on base.cm__outbox from ${role}`);
  assert.equal((await post(event)).status, 503);
  assert.equal((await read()).accepting, true);
  assert.deepEqual(await db.select().from(providerEvents), []);
  await pool.query(`grant insert on base.cm__outbox to ${role}`);
  assert.deepEqual(await (await post(event)).json(), processed);
  await pool.query(`revoke execute on function base.cm_preorg_stripe_connect_account(text,boolean) from ${role}`);
  assert.equal((await post(event)).status, 503);
});

test("V-W4-CON4 verified Connect hosts serve exact Apple Pay bytes and reconcile only managed wallet registrations", async t => {
  const fixture = await testDatabase("connectdomains");
  t.after(() => fixture.drop());
  const { db } = fixture;
  const { orgId } = await seedShop(db);
  const other = await seedShop(db);
  const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
  const association = "0123456789AB\r\n  data  \n";
  const env = {
    ARCHWAY_PLATFORM_ADMIN_KEY: platformKey, ARCHWAY_STRIPE_CONNECT_ENABLED: "1",
    STRIPE_CONNECT_APPLE_PAY_DOMAIN_ASSOCIATION: association,
    STRIPE_CONNECT_TEST_CLIENT_ID: "ca_test", STRIPE_PLATFORM_TEST_SECRET_KEY: "sk_test_" + randomUUID(),
    STRIPE_CONNECT_REDIRECT_URI: "https://admin.example/stripe",
  };
  const app = await createShopApp(db, { env });
  const host = "wallet.example";
  const file = (name: string, forwarded?: string) => app.request(`https://${name}/.well-known/apple-developer-merchantid-domain-association`,
    { headers: forwarded ? { "x-forwarded-host": forwarded } : undefined });
  const change = async (org: string, domain: string, verified?: boolean) => {
    const path = `/admin/v1/platform/shops/${org}/domains` + (verified === undefined ? "/" + domain : "");
    const response = await app.request(path, { method: verified === undefined ? "DELETE" : "POST",
      headers: { authorization: "Bearer " + platformKey, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: verified === undefined ? undefined : JSON.stringify({ host: domain, verified }) });
    assert.equal(response.status, 200, await response.text());
  };
  const id = randomUUID();
  const merchantRef = "acct_ConnectA";
  await db.insert(paymentAccounts).values({ orgId, id, paymentProvider: "stripe", merchantRef, authMode: "connect_standard",
    live: false, accepting: true, chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true, capabilitiesSyncedAt: new Date() });
  await db.insert(paymentMerchantAccounts).values({ orgId, id: randomUUID(), paymentProvider: "stripe", providerAccountId: id, externalRef: merchantRef });
  await db.update(shops).set({ stripeAccountId: merchantRef, defaultPaymentProvider: "stripe", defaultPaymentAccountId: id }).where(eq(shops.orgId, orgId));
  await change(other.orgId, "other.example", true);
  await change(orgId, host, false);
  assert.equal((await file(host)).status, 404);
  await change(orgId, host, true);
  const result = await file(host);
  assert.equal(result.status, 200);
  assert.match(result.headers.get("content-type")!, /^text\/plain/);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), Buffer.from(association));
  assert.equal(await (await file("api.example", host)).text(), association);
  assert.equal((await file("other.example")).status, 404);
  const calls: string[] = [];
  const domains = new Map<string, Stripe.PaymentMethodDomain>();
  const inactive = { status: "inactive" as const };
  const domain = (name: string): Stripe.PaymentMethodDomain => ({
    id: "pmd_" + randomBytes(6).toString("hex"), domain_name: name, object: "payment_method_domain", enabled: true,
    livemode: false, created: Math.floor(Date.now() / 1000), apple_pay: inactive, google_pay: inactive,
    klarna: inactive, amazon_pay: inactive, paypal: inactive, link: inactive,
  });
  const existing = "preexisting.example";
  domains.set(existing, domain(existing));
  let failValidation = false;
  const adapter: Required<Pick<StripePort, "ensurePaymentMethodDomain" | "validatePaymentMethodDomain" | "disablePaymentMethodDomain">> = {
    async ensurePaymentMethodDomain(name, key, options, beforeEnable) {
      assert.match(key, new RegExp("^connect-domain:" + id + ":"));
      assert.ok(options.timeoutMs > 0);
      assert.ok(name === host || name === existing);
      calls.push("ensure " + name);
      const entry = domains.get(name) ?? domain(name);
      if (!domains.has(name) || !entry.enabled) await beforeEnable?.();
      entry.enabled = true;
      domains.set(name, entry);
      return entry;
    },
    async validatePaymentMethodDomain(domainId) {
      const entry = [...domains.values()].find(d => d.id === domainId);
      assert.ok(entry?.enabled);
      assert.equal(calls.at(-1), "ensure " + entry.domain_name);
      calls.push("validate " + entry.domain_name);
      if (failValidation) throw new Error("temporary provider error");
      entry.apple_pay = { status: "active" };
      entry.google_pay = { status: "active" };
      return entry;
    },
    async disablePaymentMethodDomain(domainId) {
      const entry = domains.get(host);
      assert.ok(entry?.enabled);
      assert.equal(entry.id, domainId);
      calls.push("disable " + host);
      entry.enabled = false;
      return entry;
    },
  };
  const run = (queuedOnly = true) => reconcileConnectPaymentMethodDomains(db, orgId, { env, queuedOnly, port(live, account) {
    assert.equal(live, false);
    assert.equal(account, merchantRef);
    return adapter;
  } });
  await Promise.all([run(), run()]);
  assert.deepEqual(calls, ["ensure " + host, "validate " + host]);
  await run();
  assert.equal(calls.length, 2);
  await run(false);
  assert.equal(calls.length, 4);
  assert.equal(domains.size, 2);
  assert.equal((await readPayments(db, orgId, env)).provider.usable, false);
  const summary = await readPayments(db, orgId, { ...env, STRIPE_PLATFORM_TEST_PUBLISHABLE_KEY: "pk_test_platform" });
  assert.equal(summary.methods.find(m => m.id === "apple_pay")?.enabled, true);
  assert.equal(summary.provider.usable, true);
  assert.equal(summary.connect?.authMode, "connect_standard");
  assert.deepEqual(summary.connect?.domains, [{ host, applePay: "active", googlePay: "active" }]);
  assert.equal(JSON.stringify(summary).includes(merchantRef), false);
  failValidation = true;
  await run(false);
  assert.equal((await readPayments(db, orgId, env)).connect?.domains[0]?.applePay, "retrying");
  failValidation = false;
  await run(false);
  assert.equal((await readPayments(db, orgId, env)).connect?.domains[0]?.applePay, "active");
  await change(orgId, existing, true);
  await run();
  await change(orgId, existing);
  await run();
  assert.equal(domains.get(existing)?.enabled, true);
  await change(orgId, host, false);
  await run();
  assert.equal(domains.get(host)?.enabled, false);
  assert.equal((await file(host)).status, 404);
  await change(orgId, host, true);
  await run();
  assert.equal(domains.get(host)?.enabled, true);
  await db.insert(shopSettingsRows).values({ orgId, settings: { "checkout.applePayDomainAssociation": "override" } });
  assert.equal(await (await file(host)).text(), "override");
  await change(orgId, host);
  await change(other.orgId, host, true);
  await run();
  assert.equal(domains.get(host)?.enabled, false);
  assert.equal((await file(host)).status, 404);
  assert.equal((await db.select().from(providerFinanceState).where(eq(providerFinanceState.orgId, other.orgId))).length, 0);
  assert.deepEqual((await readPayments(db, orgId, env)).connect?.domains, []);
  await db.update(paymentAccounts).set({ accepting: false, chargesEnabled: false }).where(eq(paymentAccounts.id, id));
  assert.match((await readPayments(db, orgId, env)).connect!.banner!, /disabled charges/);
  await db.update(paymentAccounts).set({ retiredAt: new Date(), lastDisconnectedAt: new Date() }).where(eq(paymentAccounts.id, id));
  assert.match((await readPayments(db, orgId, env)).connect!.banner!, /disconnected/);
});

test("V-W4-CON1 checkout binds the platform client, merchant route and browser to the verified live account", async t => {
  const { db, orgId, shop, provider, post, begin } = await setup(t);
  provider.live = true;
  const before = await loadShopSettings(db, orgId);
  const { accountId } = await post("complete", await begin(), 200);
  const settings = await loadShopSettings(db, orgId);
  assert.notEqual(settings, before);
  await assert.rejects(goLiveSwitchAccount(db, orgId, { liveAccountId: accountId, merchantRef: provider.id }, env), /unavailable/);
  const config = { ...env, STRIPE_PLATFORM_LIVE_PUBLISHABLE_KEY: "pk_live_platform" };
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
  await withShopSettings(orgId, settings, async () => {
    const payments = paymentsFor(orgId, config);
    assert.equal(payments.stripeAccount, provider.id);
    assert.ok(payments.stripe && payments.finance && payments.taxStatus && payments.taxRegistrations);
    assert.equal(payments.publishableKey, config.STRIPE_PLATFORM_LIVE_PUBLISHABLE_KEY);
    assert.equal(paymentsFor(orgId, { ...config, ARCHWAY_STRIPE_CONNECT_ENABLED: "0" }).stripe, undefined);
    const deps = checkoutDepsFor(config, settings, payments);
    await assert.rejects(prepareCheckout(db, { ...deps, stripeAccount: "acct_Wrong" }, cart.token, cart.key), /not available/);
    config.ARCHWAY_ALLOW_LIVE_PAYMENTS = "0";
    await assert.rejects(prepareCheckout(db, deps, cart.token, cart.key), /Live payments are disabled/);
    config.ARCHWAY_ALLOW_LIVE_PAYMENTS = "1";
    const result = await prepareCheckout(db, deps, cart.token, cart.key);
    assert.equal(result.kind, "created");
    const { checkout } = result;
    assert.equal(checkout.stripeRoute?.accountId, accountId);
    const route = checkout.stripeRoute!;
    assert.deepEqual(payments.registry(orgId, { db, route }).get(route.merchantAccountId)?.route, route);
    const html = checkoutPage({ checkout, clientSecret: "cs_fixture_secret", sessionId: "cs_fixture",
      publishableKey: deps.stripePublishableKey!, stripeAccount: deps.stripeAccount, storefrontUrl: deps.storefrontUrl,
      context: { shopName: "Store", policies: [], images: new Map(), legacy: new Map() } });
    assert.match(html, /data-stripe-account="acct_Merchant" data-publishable-key="pk_live_platform"/);
    assert.ok(!html.includes(config.STRIPE_PLATFORM_LIVE_SECRET_KEY));
  });
});

test("V-W4-CON1 deployment routing uses the configured mode and exact verified origin and queues existing domains", async t => {
  const { db, app, orgId, owner, begin, post, pool } = await setup(t);
  const host = "verified.example.org";
  await pool.query("insert into base.cm__domains (org_id, host, verified) values ($1,$2,true)", [orgId, host]);
  const server = await createShopApp(app.db, { env });
  const path = `/admin/v1/orgs/${orgId}/payments`;
  const headers = { authorization: "Bearer " + owner };
  const start = (returnOrigin: string, target = server) => target.request(path + "/stripe-connect/start", {
    method: "POST", headers: { ...headers, "Idempotency-Key": randomUUID() },
    body: JSON.stringify({ live: false, returnOrigin }),
  });
  assert.equal((await start("https://" + host + ":1234")).status, 403);
  assert.equal((await start("https://" + host)).status, 200);
  const dark = await createShopApp(app.db, { env: { ...env, ARCHWAY_STRIPE_CONNECT_ENABLED: "0" } });
  assert.equal((await start(origin, dark)).status, 503);
  await post("complete", await begin(), 200);
  assert.equal((await db.select().from(providerFinanceState)).filter(row => row.feed === "payment_method_domain:" + host).length, 1);
  const summary = await (await server.request(path, { headers })).json();
  assert.equal(summary.connect.authMode, "connect_standard");
  assert.deepEqual(summary.connect.domains, [{ host, applePay: "pending", googlePay: "pending" }]);
});

test("V-W4-CON3 refuses disabled charges and re-verifies only an active connection", async t => {
  const { db, provider, post, begin } = await setup(t);
  provider.charges = false;
  await post("complete", await begin(), 409);
  assert.equal(provider.revoked, 1);
  provider.charges = true;
  const { accountId } = await post("complete", await begin(), 200);
  const request = { accountId, live: false };
  await post("complete", await begin(), 409);
  assert.equal(provider.revoked, 1);
  provider.charges = false;
  await post("verify", request, 403, "shared");
  assert.equal((await post("verify", request, 200)).accepting, false);
  provider.charges = true;
  assert.equal((await post("verify", request, 200)).accepting, true);
  const [account] = await db.select().from(paymentAccounts).where(eq(paymentAccounts.id, accountId));
  assert.ok(account.accepting && account.chargesEnabled);
  await post("disconnect", request, 200);
  await post("verify", request, 409);
});
