import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { UserError } from "../admin/input.ts";
import { adminRoutes } from "../admin/routes.ts";
import { checkoutDepsFor } from "../checkout/config.ts";
import { FakeStripe, fakeDeps, testApp, testDatabase } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { providerEvents } from "../db/schema.ts";
import { fraudPortFor } from "../fraud/config.ts";
import { getLandedCostPort } from "../landed-cost/provider.ts";
import { drainFraudWork } from "../ops/fraud-replay-worker.ts";
import { drainProviderEvents } from "../ops/provider-replay-worker.ts";
import { applySettings } from "../shop/admin.ts";
import { checkPaymentConnection, probeProvider } from "../shop/payment-probes.ts";
import { adyenConfig, authorizeNetConfig, nmiConfig, paymentsFromSettings } from "../shop/payments.ts";
import { platformShopRoutes } from "../shop/platform.ts";
import { expandSettings, settingsFromEnv } from "../shop/settings.ts";
import { SETTINGS_PAGES, type SettingsPage } from "../shop/settings-registry.ts";
import { receiveFraudWebhook } from "../webhooks/fraud.ts";
import { receiveAuthorizeNetWebhook, receiveNmiWebhook } from "../webhooks/payments.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import {
  areExperimentalAdaptersEnabled,
  assertExperimentalProviderAllowed,
  assertExperimentalSecretAllowed,
  assertExperimentalSettingsAllowed,
  EXPERIMENTAL_FRAUD_PROVIDERS,
  EXPERIMENTAL_LANDED_COST_PROVIDERS,
  EXPERIMENTAL_PAYMENT_PROVIDERS,
  EXPERIMENTAL_TAX_PROVIDERS,
  experimentalAdapterMessage,
  isExperimentalProvider,
  UNIMPLEMENTED_TAX_PROVIDERS,
  unimplementedTaxProviderMessage,
} from "./experimental.ts";
import { routingExecutors, routingExecutorsFor } from "./routing-admin.ts";

describe("experimental BYOK adapter gating", () => {
  test("provider sets match Phase 1 unverified preview adapters and exclude Phase 1 defaults", () => {
    assert.deepEqual([...EXPERIMENTAL_PAYMENT_PROVIDERS].sort(), ["adyen", "authorizenet", "nmi"]);
    assert.deepEqual([...EXPERIMENTAL_TAX_PROVIDERS].sort(), ["anrok", "avalara"]);
    assert.deepEqual([...EXPERIMENTAL_LANDED_COST_PROVIDERS].sort(), ["zonos"]);
    assert.deepEqual([...EXPERIMENTAL_FRAUD_PROVIDERS].sort(), ["nofraud", "signifyd"]);
    for (const core of ["stripe", "paypal", "braintree", "stripe_tax", "none"]) {
      assert.equal(isExperimentalProvider(core), false, core);
    }
    for (const preview of ["adyen", "nmi", "authorizenet", "avalara", "anrok", "zonos", "signifyd", "nofraud"]) {
      assert.equal(isExperimentalProvider(preview), true, preview);
    }
  });

  test("areExperimentalAdaptersEnabled defaults false and accepts only 1 or true", () => {
    for (const env of [{}, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "0" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "false" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "yes" }]) {
      assert.equal(areExperimentalAdaptersEnabled(env), false, JSON.stringify(env));
    }
    for (const env of [{ ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "true" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "TRUE" }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: " 1 " }]) {
      assert.equal(areExperimentalAdaptersEnabled(env), true, JSON.stringify(env));
    }
  });

  test("assertExperimentalSettingsAllowed rejects selecting preview adapters with 422 when disabled, and permits Phase 1 defaults and clearing", () => {
    const blocked: [string, string][] = [
      ["payments.primary", "adyen"],
      ["payments.primary", "nmi"],
      ["payments.primary", "authorizenet"],
      ["tax.provider", "avalara"],
      ["tax.provider", "anrok"],
      ["landedCost.provider", "zonos"],
      ["fraud.provider", "signifyd"],
      ["fraud.provider", "nofraud"],
    ];
    for (const [field, provider] of blocked) {
      assert.throws(
        () => assertExperimentalSettingsAllowed({ [field]: provider }, {}),
        (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED" && err.message === experimentalAdapterMessage(provider),
        `${field}=${provider}`,
      );
      assert.doesNotThrow(() => assertExperimentalSettingsAllowed({ [field]: provider }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }));
      assert.doesNotThrow(() => assertExperimentalSettingsAllowed({ [field]: provider }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "true" }));
    }
    // Phase 1 defaults and clears are always allowed even when flag is off.
    for (const patch of [
      { "payments.primary": "stripe" },
      { "payments.primary": "paypal" },
      { "payments.primary": "braintree" },
      { "payments.primary": null },
      { "tax.provider": "stripe_tax" },
      { "tax.provider": "none" },
      { "landedCost.provider": "none" },
      { "fraud.provider": "none" },
    ]) {
      assert.doesNotThrow(() => assertExperimentalSettingsAllowed(patch, {}));
    }
  });

  test("PATCH /settings refuses preview adapters with HTTP 422 by default and GET /payments exposes experimentalAdaptersEnabled", async (t) => {
    const { db, drop } = await testDatabase("exp_gate");
    t.after(drop);
    const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
    const platform = platformShopRoutes(db, platformKey);
    const made = await platform.request("/admin/v1/platform/shops", {
      method: "POST",
      headers: { authorization: "Bearer " + platformKey, "content-type": "application/json", "idempotency-key": randomUUID() },
      body: JSON.stringify({ name: "Phase1", handle: "phase1-" + randomUUID() }),
    });
    assert.equal(made.status, 201);
    const { orgId, staffKey } = await made.json() as { orgId: string; staffKey: string };

    const lockedAdmin = adminRoutes(db, { connect: { env: {} } });
    const unlockedAdmin = adminRoutes(db, { connect: { env: { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" } } });
    const req = (app: ReturnType<typeof adminRoutes>, method: string, path: string, body?: unknown) =>
      app.request(`/admin/v1/orgs/${orgId}${path}`, {
        method,
        headers: { authorization: "Bearer " + staffKey, "content-type": "application/json", "idempotency-key": randomUUID() },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    // GET /payments exposes experimentalAdaptersEnabled cleanly.
    const lockedPayments = await (await req(lockedAdmin, "GET", "/payments")).json() as { experimentalAdaptersEnabled: boolean };
    assert.equal(lockedPayments.experimentalAdaptersEnabled, false);
    const unlockedPayments = await (await req(unlockedAdmin, "GET", "/payments")).json() as { experimentalAdaptersEnabled: boolean };
    assert.equal(unlockedPayments.experimentalAdaptersEnabled, true);

    // Phase 1 defaults succeed when flag is off.
    for (const body of [
      { payments: { primary: "stripe" } },
      { payments: { primary: "braintree" } },
      { payments: { primary: "paypal" } },
      { tax: { provider: "stripe_tax" } },
      { tax: { provider: "none" } },
      { landedCost: { provider: "none" } },
      { fraud: { provider: "none" } },
    ]) {
      const res = await req(lockedAdmin, "PATCH", "/settings", body);
      assert.equal(res.status, 200, JSON.stringify(body) + " -> " + await res.text());
    }

    // All unverified preview adapters fail with HTTP 422 and actionable message when flag is off.
    for (const [provider, body] of [
      ["adyen", { payments: { primary: "adyen" } }],
      ["nmi", { payments: { primary: "nmi" } }],
      ["authorizenet", { payments: { primary: "authorizenet" } }],
      ["avalara", { tax: { provider: "avalara" } }],
      ["anrok", { tax: { provider: "anrok" } }],
      ["zonos", { landedCost: { provider: "zonos" } }],
      ["signifyd", { fraud: { provider: "signifyd" } }],
      ["nofraud", { fraud: { provider: "nofraud" } }],
    ] as const) {
      const denied = await req(lockedAdmin, "PATCH", "/settings", body);
      assert.equal(denied.status, 422, provider);
      const payload = await denied.json() as { error: string; userErrors: { code: string; message: string }[] };
      assert.equal(payload.error, experimentalAdapterMessage(provider));
      assert.equal(payload.userErrors[0]?.code, "EXPERIMENTAL_ADAPTER_DISABLED");

      // Opt-in flag unlocks sandbox configuration.
      const allowed = await req(unlockedAdmin, "PATCH", "/settings", body);
      assert.equal(allowed.status, 200, `${provider} should succeed with ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS=1: ${await allowed.text()}`);
    }

    // Unimplemented tax providers are removed from selectable registry choices and rejected even when experimental flag is on (while legacy reads still work).
    const pages = SETTINGS_PAGES as readonly SettingsPage[];
    const taxField = pages
      .find((p) => p.id === "payment-provider")
      ?.sections?.flatMap((s) => s.fields)
      .find((f) => f.name === "tax.provider");
    assert.ok(Array.isArray(taxField?.input));
    const taxOptions = (taxField.input as readonly { value: string }[]).map((o) => o.value);
    assert.deepEqual(taxOptions, ["none", "stripe_tax", "avalara", "anrok"]);
    assert.deepEqual([...UNIMPLEMENTED_TAX_PROVIDERS].sort(), ["built_in_rates", "taxjar"]);
    for (const provider of ["built_in_rates", "taxjar"] as const) {
      assert.equal(expandSettings({ "tax.provider": provider }).tax.provider, provider, "legacy stored value remains readable");
      for (const app of [lockedAdmin, unlockedAdmin]) {
        const res = await req(app, "PATCH", "/settings", { tax: { provider } });
        assert.equal(res.status, 422, `${provider} must be rejected on write`);
        const payload = await res.json() as { error: string; userErrors: { code: string }[] };
        assert.equal(payload.error, unimplementedTaxProviderMessage(provider));
        assert.equal(payload.userErrors[0]?.code, "UNIMPLEMENTED_TAX_PROVIDER");
      }
    }

    const lockedPage = await (await req(lockedAdmin, "GET", "/settings-pages/payment-provider")).json() as {
      status: { experimentalAdaptersEnabled: boolean };
    };
    assert.equal(lockedPage.status.experimentalAdaptersEnabled, false);
    const unlockedPage = await (await req(unlockedAdmin, "GET", "/settings-pages/payment-provider")).json() as {
      status: { experimentalAdaptersEnabled: boolean };
    };
    assert.equal(unlockedPage.status.experimentalAdaptersEnabled, true);

    // Direct applySettings enforces the experimental gate (cannot bypass HTTP route planner).
    await assert.rejects(
      withOrg(orgId, () => db.transaction((tx) => applySettings(tx, orgId, { payments: { primary: "adyen" } }, {}))),
      (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED",
    );

    // POST /settings/secrets refuses secrets of disabled experimental providers, while allowing Phase 1 secrets and unlocked writes.
    const oldSecretsKey = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    try {
      for (const [name, value] of [
        ["adyen.apiKey", "adyen-test-key"],
        ["nmi.securityKey", "nmi-test-key"],
        ["authorizenet.transactionKey", "anet-test-key"],
        ["avalara.licenseKey", "avalara-test-key"],
        ["anrok.apiKey", "anrok-test-key"],
        ["zonos.apiToken", "zonos-test-token"],
        ["signifyd.apiKey", "signifyd-test-key"],
        ["nofraud.apiKey", "nofraud-test-key"],
      ] as const) {
        assert.throws(
          () => assertExperimentalSecretAllowed(name, {}),
          (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED",
        );
        const denied = await req(lockedAdmin, "POST", "/settings/secrets", { name, value });
        assert.equal(denied.status, 422, name);
        const allowed = await req(unlockedAdmin, "POST", "/settings/secrets", { name, value });
        assert.equal(allowed.status, 200, `${name} should save when experimental flag is on: ${await allowed.text()}`);
      }
      const stripeSecret = await req(lockedAdmin, "POST", "/settings/secrets", { name: "stripe.secretKey", value: "sk_test_12345" });
      assert.equal(stripeSecret.status, 200);
    } finally {
      if (oldSecretsKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
      else process.env.ARCHWAY_SECRETS_KEY = oldSecretsKey;
    }

    // Connection probes reject experimental providers before contacting any upstream or checking credentials.
    for (const provider of ["adyen", "nmi", "authorizenet", "avalara", "anrok", "zonos", "signifyd", "nofraud"] as const) {
      assert.throws(
        () => assertExperimentalProviderAllowed(provider, "provider", {}),
        (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED",
      );
      assert.throws(
        () => probeProvider({ provider }, {}),
        (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED",
      );
      await assert.rejects(
        checkPaymentConnection(provider, settingsFromEnv({}), {}),
        (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED",
      );
      const deniedProbe = await req(lockedAdmin, "POST", "/settings-pages/payment-provider/test-connection", { provider });
      assert.equal(deniedProbe.status, 422, `probe ${provider}`);
    }

    // Payment routing rules reject disabled experimental providers in primary or fallback targets (both route and executor).
    const adyenAcct = await withOrg(orgId, () => registerPaymentAccount(db, orgId, { paymentProvider: "adyen", merchantRef: "adyen-ref", live: false, accepting: true }));
    const adyenMid = await withOrg(orgId, () => registerMerchantAccount(db, orgId, { providerAccountId: adyenAcct.id, externalRef: "adyen-mid" }));
    const btAcct = await withOrg(orgId, () => registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: "bt-ref", live: false, accepting: true }));
    const btMid = await withOrg(orgId, () => registerMerchantAccount(db, orgId, { providerAccountId: btAcct.id, externalRef: "bt-mid" }));

    const primaryExpRule = { priority: 1, name: "Adyen primary", paymentProvider: "adyen", providerAccountId: adyenAcct.id, merchantAccountId: adyenMid.id };
    const fallbackExpRule = {
      priority: 2, name: "BT with Adyen fallback", paymentProvider: "braintree", providerAccountId: btAcct.id, merchantAccountId: btMid.id,
      fallbacks: [{ paymentProvider: "adyen", providerAccountId: adyenAcct.id, merchantAccountId: adyenMid.id }],
    };
    assert.equal((await req(lockedAdmin, "POST", "/payments/routing-rules", primaryExpRule)).status, 422);
    assert.equal((await req(lockedAdmin, "POST", "/payments/routing-rules", fallbackExpRule)).status, 422);
    await assert.rejects(
      routingExecutors["cm.payments.create_routing_rule"]!(
        { db, orgId, requestId: "req-exp", requester: { kind: "person", id: "owner", display: "Owner", role: "owner", orgId } },
        { body: primaryExpRule },
      ),
      (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED",
    );
    const unlockedRule = await req(unlockedAdmin, "POST", "/payments/routing-rules", fallbackExpRule);
    assert.equal(unlockedRule.status, 201, await unlockedRule.text());

    for (const [provider, body] of [
      ["adyen", { adyen: { merchantAccount: "TestMerchant" } }],
      ["nmi", { nmi: { tokenizationKey: "nmi-tok-123" } }],
      ["authorizenet", { authorizenet: { apiLoginId: "anet-login" } }],
      ["avalara", { avalara: { accountId: "12345", companyCode: "ACME" } }],
      ["anrok", { anrok: { environment: "sandbox" } }],
      ["zonos", { zonos: { accountNumber: "acct-123" } }],
      ["signifyd", { signifyd: { environment: "sandbox" } }],
      ["nofraud", { nofraud: { environment: "sandbox" } }],
    ] as const) {
      const denied = await req(lockedAdmin, "PATCH", "/settings", body);
      assert.equal(denied.status, 422, `non-secret key for ${provider} must be rejected`);
      const payload = await denied.json() as { error: string; userErrors: { code: string }[] };
      assert.equal(payload.error, experimentalAdapterMessage(provider));
      assert.equal(payload.userErrors[0]?.code, "EXPERIMENTAL_ADAPTER_DISABLED");
    }
    assert.equal((await req(lockedAdmin, "PATCH", "/settings", { adyen: { merchantAccount: null } })).status, 200);

    const lockedStatus = (await (await req(lockedAdmin, "GET", "/settings-pages/payment-provider")).json() as {
      status: {
        experimentalAdaptersEnabled: boolean;
        webhooks: Record<string, unknown>;
        providers: Record<string, unknown>;
        taxProviders: Record<string, unknown>;
      };
    }).status;
    assert.equal(lockedStatus.experimentalAdaptersEnabled, false);
    assert.deepEqual(Object.keys(lockedStatus.webhooks).sort(), ["braintree", "paypal", "stripe"]);
    assert.deepEqual(Object.keys(lockedStatus.providers).sort(), ["braintree", "paypal", "stripe"]);
    assert.deepEqual(lockedStatus.taxProviders, {});

    const unlockedStatus = (await (await req(unlockedAdmin, "GET", "/settings-pages/payment-provider")).json() as {
      status: {
        webhooks: Record<string, unknown>;
        providers: Record<string, unknown>;
        taxProviders: Record<string, unknown>;
      };
    }).status;
    assert.ok("adyen" in unlockedStatus.webhooks && "signifyd" in unlockedStatus.webhooks);
    assert.ok("adyen" in unlockedStatus.providers && "zonos" in unlockedStatus.providers);
    assert.deepEqual(Object.keys(unlockedStatus.taxProviders).sort(), ["anrok", "avalara"]);

    await assert.rejects(
      routingExecutorsFor({})["cm.payments.create_routing_rule"]!(
        { db, orgId, requestId: "req-exp-direct", requester: { kind: "person", id: "owner", display: "Owner", role: "owner", orgId } },
        { body: primaryExpRule },
      ),
      (err: unknown) => err instanceof UserError && err.status === 422 && err.code === "EXPERIMENTAL_ADAPTER_DISABLED",
    );

    const expSettings = expandSettings({
      "payments.primary": "adyen",
      "adyen.merchantAccount": "MerchantA",
      "adyen.clientKey": "test_CLIENTKEY1234",
      "adyen.apiKey": "adyen-api",
      "adyen.hmacKey": "aa".repeat(32),
      "adyen.environment": "test",
      "nmi.securityKey": "nmi-sec",
      "nmi.tokenizationKey": "nmi-tok",
      "nmi.webhookSigningKey": "nmi-whk",
      "nmi.environment": "sandbox",
      "authorizenet.apiLoginId": "anet-id",
      "authorizenet.transactionKey": "anet-tx",
      "authorizenet.clientKey": "anet-ck",
      "authorizenet.signatureKey": "ab".repeat(64),
      "authorizenet.environment": "sandbox",
      "tax.provider": "avalara",
      "avalara.accountId": "1234",
      "avalara.companyCode": "SHOP",
      "avalara.licenseKey": "lic",
      "avalara.environment": "sandbox",
      "signifyd.apiKey": "sig-key",
      "signifyd.environment": "sandbox",
      "nofraud.apiKey": "nf-key",
      "nofraud.environment": "sandbox",
    });
    assert.equal(adyenConfig(expSettings, {}), undefined);
    assert.equal(nmiConfig(expSettings, {}), undefined);
    assert.equal(authorizeNetConfig(expSettings, {}), undefined);
    const lockedBuilt = paymentsFromSettings(expSettings, {}, [], orgId);
    assert.equal(lockedBuilt.adyen, undefined);
    assert.equal(lockedBuilt.nmi, undefined);
    assert.equal(lockedBuilt.authorizenet, undefined);
    assert.equal(lockedBuilt.tax, undefined);
    assert.equal(lockedBuilt.taxFor?.("avalara"), undefined);
    assert.equal(lockedBuilt.taxFor?.("anrok"), undefined);
    assert.equal(
      lockedBuilt.registry(orgId, {
        db,
        route: { orgId, paymentProvider: "adyen", accountId: adyenAcct.id, merchantAccountId: adyenMid.id, live: false },
      }).size,
      0,
    );
    const lockedCheckout = checkoutDepsFor({}, expSettings, lockedBuilt);
    assert.equal(lockedCheckout.adyenPrimary, undefined);
    assert.equal(lockedCheckout.adyen?.(orgId), undefined);
    assert.equal(lockedCheckout.hostedCardPrimary, undefined);
    assert.equal(lockedCheckout.hostedCard, undefined);
    assert.equal(lockedCheckout.tax, undefined);
    assert.equal(fraudPortFor(expSettings, { provider: "signifyd", live: false }, { env: {} }), null);
    assert.equal(fraudPortFor(expSettings, { provider: "nofraud", live: false }, { env: {} }), null);
    await assert.rejects(
      withOrg(orgId, () => getLandedCostPort(db, orgId, false, undefined, {})),
      /ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS/,
    );

    const hookApp = testApp(db, fakeDeps(new FakeStripe(), {
      paymentsShop: orgId,
      adyen: () => ({ merchantAccount: "MerchantA", clientKey: "test_CLIENTKEY1234", apiKey: "adyen-api", hmacKey: "aa".repeat(32), live: false }),
    }));
    const adyenHook = await hookApp.request(`/webhooks/payments/adyen/${orgId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ live: "false", notificationItems: [] }),
    });
    assert.equal(adyenHook.status, 503);
    assert.equal((await receiveNmiWebhook(db, orgId, new Request("http://localhost/webhooks/payments/nmi", { method: "POST", body: "{}" }), {})).status, 503);
    assert.equal((await receiveAuthorizeNetWebhook(db, orgId, new Request("http://localhost/webhooks/payments/authorizenet", { method: "POST", body: "{}" }), {})).status, 503);
    assert.equal((await receiveFraudWebhook(db, orgId, "signifyd", new Request("http://localhost/webhooks/fraud/signifyd", { method: "POST", body: "{}" }), undefined, {})).status, 503);
    assert.equal((await receiveFraudWebhook(db, orgId, "nofraud", new Request("http://localhost/webhooks/fraud/nofraud", { method: "POST", body: "{}" }), undefined, {})).status, 503);

    await withOrg(orgId, () => db.insert(providerEvents).values({
      orgId,
      provider: "adyen",
      eventId: "evt_exp_locked_1",
      type: "AUTHORISATION",
      envelopeVersion: 1,
      providerAccountId: adyenAcct.id,
      merchantAccountId: adyenMid.id,
      payload: { version: 1 },
    }));
    const replayCounts = await drainProviderEvents(db, {}, orgId, undefined, 25, undefined, {});
    assert.deepEqual(replayCounts, { processed: 0, duplicate: 0, failed: 0, skipped: 0, deadLettered: 0 });
    const fraudCounts = await drainFraudWork(db, orgId, { env: {} });
    assert.deepEqual(fraudCounts, { processed: 0, duplicate: 0, failed: 0, deadLettered: 0, submitted: 0, operations: 0 });
  });
});
