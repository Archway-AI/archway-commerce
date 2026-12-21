import { withOrg } from "../db/org-scope.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { adminRoutes } from "../admin/routes.ts";
import { checkoutPolicy } from "../checkout/start.ts";
import { seedShop } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { loadShopSettings } from "../shop/settings.ts";
import { readPayments } from "../shop/payments-admin.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { resolveRoute } from "./accounts.ts";
import { FakePayPal } from "./fake-paypal.ts";
import { paypalConnectEnabled } from "./paypal-connect-config.ts";

const origin = "https://admin.example.org";
const env = {
  ARCHWAY_PAYPAL_PARTNER_ENABLED: "1", PAYPAL_PARTNER_REDIRECT_URI: origin + "/settings/payments",
  PAYPAL_PARTNER_BN_CODE: "PPCP_TEST", PAYPAL_PARTNER_TEST_CLIENT_ID: "platform",
  PAYPAL_PARTNER_TEST_CLIENT_SECRET: "test-only", PAYPAL_PARTNER_MERCHANT_ID_TEST: "partner",
  PAYPAL_PARTNER_WEBHOOK_ID_TEST: "webhook", ARCHWAY_ALLOW_LIVE_PAYMENTS: "1",
  PAYPAL_PARTNER_LIVE_CLIENT_ID: "live-id", PAYPAL_PARTNER_LIVE_CLIENT_SECRET: "live-secret",
  PAYPAL_PARTNER_MERCHANT_ID_LIVE: "live-partner", PAYPAL_PARTNER_WEBHOOK_ID_LIVE: "live-webhook",
};

test("PayPal referrals require explicit enablement, HTTPS and complete mode-isolated settings", () => {
  assert.ok(paypalConnectEnabled(false, env));
  assert.ok(paypalConnectEnabled(true, env));
  for (const name of Object.keys(env).filter(name => !name.includes("LIVE"))) {
    assert.equal(paypalConnectEnabled(false, { ...env, [name]: "" }), false, name);
  }
  assert.equal(paypalConnectEnabled(false, { ...env, PAYPAL_PARTNER_REDIRECT_URI: "http://admin.example.org" }), false);
  assert.equal(paypalConnectEnabled(true, { ...env, PAYPAL_PARTNER_LIVE_CLIENT_ID: "platform" }), false);
  assert.equal(paypalConnectEnabled(true, { ...env, ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" }), false);
});

test("V-W5-PP1 owner referral binds actor, shop, mode and seller, handles permission loss and preserves route history", async t => {
  const { admin: { pool, db }, app } = await restrictedTestDatabase(t, "paypalconnect");
  const { orgId } = await seedShop(db);
  const other = await seedShop(db);
  const owner = testKey(orgId);
  const second = testKey("second");
  const staff = testKey("staff");
  const stranger = testKey(other.orgId);
  await seedKey(db, orgId, owner);
  await seedKey(db, orgId, second);
  await seedKey(db, orgId, staff, "staff");
  await seedKey(db, other.orgId, stranger);
  const fake = new FakePayPal();
  const deployment: NodeJS.ProcessEnv = { ...env };
  const admin = adminRoutes(app.db, { paypalConnect: { env: deployment, fetch: fake.fetch } });
  const post = async (action: string, payload: object, expected: number, key = owner) => {
    const response = await admin.request(`/admin/v1/orgs/${key === stranger ? other.orgId : orgId}/payments/paypal-connect/${action}`, {
      method: "POST", headers: { authorization: "Bearer " + key, "Idempotency-Key": randomUUID() }, body: JSON.stringify(payload),
    });
    const result = await response.json();
    assert.equal(response.status, expected, action + " " + JSON.stringify(result));
    return result;
  };
  const request = { live: false, returnOrigin: origin };
  const merchantId = "SELLER";
  const begin = async () => {
    const { state, nonce, authorizeUrl } = await post("start", request, 200);
    const token = new URL(authorizeUrl).searchParams.get("token");
    assert.ok(token);
    const tracking_id = fake.referrals.get(token)?.tracking_id;
    assert.ok(tracking_id);
    const { rows } = await pool.query("select * from base.cm__paypal_connect_states where id=$1", [tracking_id]);
    assert.equal(rows[0].state_sha256, createHash("sha256").update(state).digest("hex"));
    assert.equal(rows[0].nonce_sha256, createHash("sha256").update(nonce).digest("hex"));
    fake.merchants.set(merchantId, {
      tracking_id, payments_receivable: true, primary_email_confirmed: true,
      oauth_integrations: [{ oauth_third_party: [{ partner_client_id: "platform", scopes: [
        "https://uri.paypal.com/services/payments/payment/authcapture", "https://uri.paypal.com/services/payments/refund",
      ] }] }],
    });
    return { ...request, state, nonce, merchantId };
  };
  await post("start", request, 403, staff);
  const expired = await begin();
  await pool.query("update base.cm__paypal_connect_states set expires_at = now() - interval '1 minute'");
  await post("complete", expired, 409);
  const invalid = await begin();
  await post("complete", { ...invalid, merchantId: "OTHER" }, 409);
  await post("complete", invalid, 409);
  const callback = await begin();
  const before = fake.requests.length;
  await post("complete", callback, 409, second);
  await post("complete", callback, 409, stranger);
  await post("complete", { ...callback, nonce: "wrong" }, 409);
  await post("complete", { ...callback, live: true }, 409);
  assert.equal(fake.requests.length, before);
  const { accountId } = await post("complete", callback, 200);
  await post("complete", callback, 409);
  const route = await withOrg(orgId, () => resolveRoute(db, orgId, "paypal"));
  assert.equal(route.accountId, accountId);
  const settings = await loadShopSettings(db, orgId);
  assert.notEqual(settings.payments.primary, "paypal");
  const primary = await pool.query("select default_payment_provider, default_payment_account_id, wallet_payment_provider, wallet_payment_account_id from base.cm__shops where org_id=$1", [orgId]);
  assert.deepEqual(primary.rows, [{ default_payment_provider: null, default_payment_account_id: null,
    wallet_payment_provider: null, wallet_payment_account_id: null }]);
  delete deployment.ARCHWAY_PAYPAL_PARTNER_ENABLED;
  assert.equal(paypalConnectEnabled(false, deployment), false);
  await post("start", request, 503);
  await post("complete", callback, 503);
  const summary = await withOrg(orgId, () => readPayments(db, orgId, deployment));
  assert.equal(summary.paypalConnect?.usable, true);
  assert.deepEqual(paymentsFromSettings(settings, deployment, [], orgId).paypal, {
    clientId: "platform", merchantId, live: false, accountId,
  });
  const account = { accountId, live: false };
  const seller = fake.merchants.get(merchantId)!;
  fake.merchants.set(merchantId, { ...seller, oauth_integrations: [] });
  assert.equal((await post("verify", account, 200)).accepting, false);
  await assert.rejects(withOrg(orgId, () => resolveRoute(db, orgId, "paypal")));
  fake.merchants.set(merchantId, seller);
  assert.equal((await post("verify", account, 200)).accepting, true);
  const checkoutEligible = async () => {
    const [policy] = await withOrg(orgId, () => checkoutPolicy(db, orgId, null, new Date()));
    return policy.routes.some(r => r.accountId === accountId && r.accepting && !r.retired && r.active);
  };
  assert.equal(await checkoutEligible(), true);
  await post("disconnect", account, 200);
  assert.equal(await checkoutEligible(), false);
  await assert.rejects(withOrg(orgId, () => resolveRoute(db, orgId, "paypal")));
  await post("verify", account, 409);
  const { rows } = await pool.query("select * from base.cm__payment_accounts where id=$1", [accountId]);
  assert.equal(rows[0].auth_mode, "oauth_partner");
  assert.equal(rows[0].merchant_ref, merchantId);
  assert.ok(rows[0].last_disconnected_at);
  deployment.ARCHWAY_PAYPAL_PARTNER_ENABLED = "1";
  await post("complete", await begin(), 200);
  assert.deepEqual(await withOrg(orgId, () => resolveRoute(db, orgId, "paypal")), route);
  assert.equal(await checkoutEligible(), true);
});
