// PG18 integration tests for loadPaymentRouteState and readPayments / GET /payments:
// verifies shopCountry is loaded from base.cm__shops and Braintree Admin readiness matches checkout geography and 3DS rules.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { paymentRoutingFallbacks, paymentRoutingRules, shops } from "../db/schema.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { loadPaymentRouteState, readPayments } from "./payments-admin.ts";
import { platformShopRoutes } from "./platform.ts";
import { invalidateShopSettings } from "./settings.ts";

let fixture: Awaited<ReturnType<typeof testDatabase>>;
let admin: ReturnType<typeof adminRoutes>;
const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
const originalSecretsKey = process.env.ARCHWAY_SECRETS_KEY;

before(async () => {
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  fixture = await testDatabase("paymentsadmin");
  admin = adminRoutes(fixture.db, {});
});

after(async () => {
  if (originalSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
  else process.env.ARCHWAY_SECRETS_KEY = originalSecretsKey;
  await fixture?.drop();
});

async function createBraintreeShop(country: string, currency: string) {
  const platform = platformShopRoutes(fixture.db, platformKey);
  const made = await platform.request("/admin/v1/platform/shops", {
    method: "POST",
    headers: { authorization: "Bearer " + platformKey, "content-type": "application/json" },
    body: JSON.stringify({ name: `BT ${country}`, handle: `bt-${country.toLowerCase()}-${randomUUID().slice(0, 8)}` }),
  });
  assert.equal(made.status, 201);
  const { orgId, staffKey } = (await made.json()) as { orgId: string; staffKey: string };
  const base = `/admin/v1/orgs/${orgId}`;
  const req = async (route: string, method: "GET" | "PATCH" | "POST", body?: unknown) => {
    const res = await admin.request(`${base}${route}`, {
      method,
      headers: { authorization: "Bearer " + staffKey, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res;
  };

  const suffix = randomUUID().slice(0, 8);
  const privateKey = "bt_priv_" + randomBytes(8).toString("hex");
  const btCreds = {
    merchantId: `bt_merch_${country.toLowerCase()}_${suffix}`,
    merchantAccountId: `bt_acct_${currency.toLowerCase()}_${suffix}`,
    publicKey: `bt_pub_${country.toLowerCase()}_${suffix}`,
    environment: "sandbox",
  };
  assert.equal((await req("/settings", "PATCH", { payments: { primary: "braintree" }, braintree: btCreds })).status, 200);
  assert.equal((await req("/settings/secrets", "POST", { name: "braintree.privateKey", value: privateKey })).status, 200);

  const btAcct = await registerPaymentAccount(fixture.db, orgId, {
    paymentProvider: "braintree",
    merchantRef: btCreds.merchantId,
    live: false,
    accepting: true,
  });
  const btMerchant = await registerMerchantAccount(fixture.db, orgId, {
    providerAccountId: btAcct.id,
    externalRef: btCreds.merchantAccountId,
    currency,
    isDefault: true,
  });
  await fixture.db.update(shops).set({
    country,
    currency,
    defaultPaymentProvider: "braintree",
    defaultPaymentAccountId: btAcct.id,
  }).where(eq(shops.orgId, orgId));
  invalidateShopSettings(fixture.db, orgId);

  return { orgId, staffKey, btAcct, btMerchant, privateKey, req };
}

describe("loadPaymentRouteState and GET /payments Braintree readiness on PG18", () => {
  test("loads shopCountry from base.cm__shops and matches checkout readiness across US, CA, AU, DE, GB and 3DS policies", async () => {
    const methodEnabled = (view: Awaited<ReturnType<typeof readPayments>>, id: string) =>
      view.methods.find((m) => m.id === id)?.enabled;

    for (const scenario of [
      { country: "US", currency: "USD", usableOffSca: true, venmo: true },
      { country: "CA", currency: "CAD", usableOffSca: true, venmo: false },
      { country: "AU", currency: "AUD", usableOffSca: false, venmo: false },
      { country: "DE", currency: "EUR", usableOffSca: false, venmo: false },
      { country: "GB", currency: "GBP", usableOffSca: false, venmo: false },
    ]) {
      const shop = await createBraintreeShop(scenario.country, scenario.currency);
      const routeState = await loadPaymentRouteState(fixture.db, shop.orgId, "USD");
      assert.equal(routeState.shopCountry, scenario.country);
      assert.equal(routeState.currency, scenario.currency);
      assert.equal(routeState.primaryProvider, "braintree");

      for (const policy of ["off", "sca_only", "required"] as const) {
        assert.equal((await shop.req("/settings", "PATCH", { braintree: { threeDSecure: policy } })).status, 200);
        const view = await readPayments(fixture.db, shop.orgId, {});
        const apiRes = await shop.req("/payments", "GET");
        assert.equal(apiRes.status, 200);
        const apiBody = await apiRes.text();
        assert.equal(apiBody.includes(shop.privateKey), false, "response must not leak Braintree private key");
        assert.deepEqual(JSON.parse(apiBody), view);

        assert.equal(view.shopCountry, scenario.country);
        if (scenario.usableOffSca) {
          assert.equal(view.provider.usable, true, `${scenario.country} ${policy} usable`);
          assert.equal(methodEnabled(view, "paypal"), true, `${scenario.country} ${policy} paypal`);
          assert.equal(methodEnabled(view, "venmo"), scenario.venmo, `${scenario.country} ${policy} venmo`);
          if (policy === "required") {
            assert.equal(methodEnabled(view, "braintree"), false, `${scenario.country} required cards blocked`);
            assert.ok(view.provider.problems.some((p) => /card payments are blocked/i.test(p)));
          } else {
            assert.equal(methodEnabled(view, "braintree"), true, `${scenario.country} ${policy} cards enabled`);
            assert.deepEqual(view.provider.problems, []);
          }
        } else {
          assert.equal(view.provider.usable, false, `${scenario.country} ${policy} must be unusable`);
          assert.equal(methodEnabled(view, "braintree"), false, `${scenario.country} ${policy} cards disabled`);
          assert.equal(methodEnabled(view, "paypal"), false, `${scenario.country} ${policy} paypal disabled`);
          assert.equal(methodEnabled(view, "venmo"), false, `${scenario.country} ${policy} venmo disabled`);
          assert.ok(
            view.provider.problems.some((p) => /US or CA/i.test(p) && p.includes(scenario.country)),
            `${scenario.country} ${policy} problems: ${JSON.stringify(view.provider.problems)}`,
          );
        }
      }
    }
  });

  test("AU Braintree primary with an active Stripe fallback routing rule on PG18 stays usable while Braintree methods stay disabled", async () => {
    const shop = await createBraintreeShop("AU", "AUD");
    const stripeSk = "sk_test_" + randomBytes(12).toString("hex");
    const stripePk = "pk_test_" + randomBytes(12).toString("hex");
    assert.equal((await shop.req("/settings", "PATCH", { stripe: { publishableKey: stripePk }, braintree: { threeDSecure: "sca_only" } })).status, 200);
    assert.equal((await shop.req("/settings/secrets", "POST", { name: "stripe.secretKey", value: stripeSk })).status, 200);

    const stripeAcct = await registerPaymentAccount(fixture.db, shop.orgId, {
      paymentProvider: "stripe",
      merchantRef: "acct_au_fallback",
      live: false,
      accepting: true,
    });
    const stripeMerchant = await registerMerchantAccount(fixture.db, shop.orgId, {
      providerAccountId: stripeAcct.id,
      externalRef: "acct_au_fallback",
      currency: "AUD",
      isDefault: false,
    });
    const ruleId = randomUUID();
    await fixture.db.insert(paymentRoutingRules).values({
      id: ruleId,
      orgId: shop.orgId,
      priority: 1,
      name: "AU fallback to Stripe",
      channel: "checkout",
      paymentProvider: "braintree",
      providerAccountId: shop.btAcct.id,
      merchantAccountId: shop.btMerchant.id,
      createdBy: "test",
      onInactiveTarget: "skip_to_next",
    });
    await fixture.db.insert(paymentRoutingFallbacks).values({
      orgId: shop.orgId,
      ruleId,
      position: 1,
      paymentProvider: "stripe",
      providerAccountId: stripeAcct.id,
      merchantAccountId: stripeMerchant.id,
    });

    const view = await readPayments(fixture.db, shop.orgId, {});
    assert.equal(view.shopCountry, "AU");
    assert.equal(view.provider.usable, true);
    assert.equal(view.methods.find((m) => m.id === "braintree")?.enabled, false);
    assert.equal(view.methods.find((m) => m.id === "paypal")?.enabled, false);
    assert.equal(view.methods.find((m) => m.id === "venmo")?.enabled, false);
    assert.ok(view.provider.problems.some((p) => /fall back/i.test(p) && /AU/.test(p)));
  });
});
