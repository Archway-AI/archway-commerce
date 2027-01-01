// Verifies that GET /payments (`provider.usable` and `provider.problems`) shares checkout's readiness rules,
// leaks no credentials or account identifiers, and leaves checkout's own accept/refuse decisions unchanged.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { describe, mock, test } from "node:test";
import { checkoutDepsFor } from "../checkout/config.ts";
import { createSession } from "../checkout/core.ts";
import {
  checkoutPaymentReadiness,
  hasFollowableCheckoutRule,
  isCheckoutPaymentConfigured,
  isPrimaryProviderAllowed,
  isStripeCheckoutReady,
  selectCandidateRoute,
  stripeRouteBindingValid,
} from "../checkout/payment-readiness.ts";
import { routingHealth, type CheckoutCandidate } from "../checkout/routing.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { buildPaymentsView, providerReadiness, type PaymentsRouteState } from "./payments-admin.ts";
import { paymentsFromSettings } from "./payments.ts";
import { expandSettings, withShopSettings, type ShopSettings } from "./settings.ts";

const testClient = "test_" + randomBytes(8).toString("hex");
const liveClient = "live_" + randomBytes(8).toString("hex");

const ORG_ID = "01950000-0000-7000-8000-000000000001";
const ACCT_ID = "01950000-0000-7000-8000-000000000002";
const MERCH_ID = "01950000-0000-7000-8000-000000000003";

const NO_ROUTES: PaymentsRouteState = {
  currency: "USD",
  hasAccounts: false,
  primaryProvider: null,
  routes: [],
};

function candidate(overrides: Partial<CheckoutCandidate> = {}): CheckoutCandidate {
  return {
    provider: "stripe",
    accountId: ACCT_ID,
    merchantAccountId: MERCH_ID,
    live: false,
    currency: null,
    region: null,
    isDefault: true,
    primary: null,
    primaryProvider: null,
    wallet: null,
    walletProvider: null,
    connected: true,
    retired: false,
    accepting: true,
    active: true,
    stripeAccount: null,
    ...overrides,
  };
}

function assertNoLeaks(value: unknown, forbidden: readonly string[]) {
  const text = JSON.stringify(value);
  for (const item of forbidden) {
    assert.equal(text.includes(item), false, `response leaked forbidden fragment: ${item}`);
  }
}

const DB_REACHED = Symbol("db-reached");
/** Guard DB that throws DB_REACHED the moment createSession passes its configuration gate into prepareCheckout. */
const guardDb = new Proxy({}, {
  get() {
    throw DB_REACHED;
  },
}) as never;

async function checkoutConfigOutcome(
  deps: ReturnType<typeof checkoutDepsFor>,
  input: { token: string; key?: string; settings?: ShopSettings } = { token: "tok", key: "secret" },
) {
  const run = async () => {
    try {
      return await createSession(guardDb, { ...deps, paymentsShop: ORG_ID }, { token: input.token, key: input.key });
    } catch (error) {
      if (error === DB_REACHED) return { kind: "passed_config_gate" as const };
      throw error;
    }
  };
  return withShopSettings(ORG_ID, input.settings ?? expandSettings({}), run);
}

describe("GET /payments usability matches checkout (shared rule)", () => {
  test("Stripe BYOK without publishable key in default embedded checkout is not usable and says why", async () => {
    const sk = "sk_test_" + randomBytes(12).toString("hex");
    const settings = expandSettings({ "stripe.secretKey": sk });
    const view = buildPaymentsView({ orgId: ORG_ID, settings, env: {}, routeState: NO_ROUTES });
    assert.equal(view.experimentalAdaptersEnabled, false);
    assert.equal(buildPaymentsView({ orgId: ORG_ID, settings, env: { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }, routeState: NO_ROUTES }).experimentalAdaptersEnabled, true);

    assert.deepEqual(view.provider, {
      name: "Stripe",
      connected: true,
      mode: "test",
      livePaymentsAllowed: false,
      usable: false,
      problems: ["Save your Stripe publishable key for embedded checkout."],
    });
    assertNoLeaks(view, [sk, "sk_test"]);

    const deps = checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [], ORG_ID));
    assert.deepEqual(await checkoutConfigOutcome(deps), { kind: "not_configured" });
  });

  test("Stripe BYOK with both test keys is usable, and hosted checkout is usable with only the secret key", async () => {
    const sk = "sk_test_" + randomBytes(12).toString("hex");
    const pk = "pk_test_" + randomBytes(12).toString("hex");
    const both = expandSettings({ "stripe.secretKey": sk, "stripe.publishableKey": pk });
    const bothView = buildPaymentsView({ orgId: ORG_ID, settings: both, env: {}, routeState: NO_ROUTES });

    assert.deepEqual(bothView.provider, {
      name: "Stripe",
      connected: true,
      mode: "test",
      livePaymentsAllowed: false,
      usable: true,
      problems: [],
    });
    assertNoLeaks(bothView, [sk, pk, "sk_test", "pk_test"]);
    assert.deepEqual(
      await checkoutConfigOutcome(checkoutDepsFor({}, both, paymentsFromSettings(both, {}, [], ORG_ID))),
      { kind: "passed_config_gate" },
    );

    const hosted = expandSettings({ "stripe.secretKey": sk, "checkout.ui": "hosted" });
    const hostedView = buildPaymentsView({ orgId: ORG_ID, settings: hosted, env: {}, routeState: NO_ROUTES });
    assert.equal(hostedView.provider.usable, true);
    assert.deepEqual(hostedView.provider.problems, []);
    assert.deepEqual(
      await checkoutConfigOutcome(checkoutDepsFor({}, hosted, paymentsFromSettings(hosted, {}, [], ORG_ID))),
      { kind: "passed_config_gate" },
    );
  });

  test("Stripe BYOK live mode enforces both live permission and publishable key", async () => {
    const sk = "sk_live_" + randomBytes(12).toString("hex");
    const pk = "pk_live_" + randomBytes(12).toString("hex");
    const missingPk = expandSettings({ "stripe.secretKey": sk });
    const withPk = expandSettings({ "stripe.secretKey": sk, "stripe.publishableKey": pk });

    const blockedAndMissing = buildPaymentsView({ orgId: ORG_ID, settings: missingPk, env: {}, routeState: NO_ROUTES });
    assert.equal(blockedAndMissing.provider.mode, "live");
    assert.equal(blockedAndMissing.provider.livePaymentsAllowed, false);
    assert.equal(blockedAndMissing.provider.usable, false);
    assert.deepEqual(blockedAndMissing.provider.problems, [
      "Live payments are off for this deployment.",
      "Save your Stripe publishable key for embedded checkout.",
    ]);
    assertNoLeaks(blockedAndMissing, [sk, "sk_live"]);

    const allowedMissingPk = buildPaymentsView({
      orgId: ORG_ID, settings: missingPk, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }, routeState: NO_ROUTES,
    });
    assert.equal(allowedMissingPk.provider.livePaymentsAllowed, true);
    assert.equal(allowedMissingPk.provider.usable, false);
    assert.deepEqual(allowedMissingPk.provider.problems, ["Save your Stripe publishable key for embedded checkout."]);
    assert.deepEqual(
      await checkoutConfigOutcome(checkoutDepsFor({ ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }, missingPk, paymentsFromSettings(missingPk, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }, [], ORG_ID))),
      { kind: "not_configured" },
    );

    const blockedWithPk = buildPaymentsView({ orgId: ORG_ID, settings: withPk, env: {}, routeState: NO_ROUTES });
    assert.equal(blockedWithPk.provider.usable, false);
    assert.deepEqual(blockedWithPk.provider.problems, ["Live payments are off for this deployment."]);
    assert.deepEqual(
      await checkoutConfigOutcome(checkoutDepsFor({}, withPk, paymentsFromSettings(withPk, {}, [], ORG_ID))),
      { kind: "not_configured" },
    );

    const readyLive = buildPaymentsView({
      orgId: ORG_ID, settings: withPk, env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }, routeState: NO_ROUTES,
    });
    assert.equal(readyLive.provider.mode, "live");
    assert.equal(readyLive.provider.livePaymentsAllowed, true);
    assert.equal(readyLive.provider.usable, true);
    assert.deepEqual(readyLive.provider.problems, []);
    assertNoLeaks(readyLive, [sk, pk, "sk_live", "pk_live"]);
    assert.deepEqual(
      await checkoutConfigOutcome(checkoutDepsFor({ ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }, withPk, paymentsFromSettings(withPk, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }, [], ORG_ID))),
      { kind: "passed_config_gate" },
    );
  });

  test("Stripe BYOK with only a publishable key, or with registered accounts but no active Stripe route, is not usable", () => {
    const pk = "pk_test_" + randomBytes(12).toString("hex");
    const onlyPk = expandSettings({ "stripe.publishableKey": pk });
    const onlyPkView = buildPaymentsView({ orgId: ORG_ID, settings: onlyPk, env: {}, routeState: NO_ROUTES });
    assert.equal(onlyPkView.provider.connected, false);
    assert.equal(onlyPkView.provider.usable, false);
    assert.deepEqual(onlyPkView.provider.problems, ["Save your Stripe secret key."]);
    assertNoLeaks(onlyPkView, [pk, "pk_test"]);

    const sk = "sk_test_" + randomBytes(12).toString("hex");
    const both = expandSettings({ "stripe.secretKey": sk, "stripe.publishableKey": pk });
    const missingRouteView = buildPaymentsView({
      orgId: ORG_ID,
      settings: both,
      env: {},
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: null,
        routes: [candidate({ provider: "braintree", connected: false })],
      },
    });
    assert.equal(missingRouteView.provider.connected, true);
    assert.equal(missingRouteView.provider.usable, false);
    assert.deepEqual(missingRouteView.provider.problems, ["This store does not have an active Stripe payment account for checkout."]);
    assertNoLeaks(missingRouteView, [sk, pk, ACCT_ID, MERCH_ID]);
  });

  test("Stripe Connect requires a platform publishable key for embedded checkout and respects banners", () => {
    const connectEnvBase = {
      ARCHWAY_STRIPE_CONNECT_ENABLED: "1",
      STRIPE_CONNECT_REDIRECT_URI: "https://admin.example.org/payments",
      STRIPE_CONNECT_TEST_CLIENT_ID: "ca_test",
      STRIPE_CONNECT_LIVE_CLIENT_ID: "ca_live",
      STRIPE_PLATFORM_TEST_SECRET_KEY: "sk_test_platform_" + randomBytes(6).toString("hex"),
      STRIPE_PLATFORM_LIVE_SECRET_KEY: "sk_live_platform_" + randomBytes(6).toString("hex"),
    };
    const connectSummary = {
      enabled: true, testEnabled: true, liveEnabled: true, live: false,
      authMode: "connect_standard" as const,
      chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true,
      capabilitiesSyncedAt: null, lastDisconnectedAt: null,
      banner: null as string | null, disconnected: false, domains: [],
    };
    const settings = expandSettings({});
    const missingPlatformPk = buildPaymentsView({
      orgId: ORG_ID,
      settings,
      env: connectEnvBase,
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: "stripe",
        routes: [candidate({ stripeAccount: "acct_Connect123", primary: ACCT_ID, primaryProvider: "stripe" })],
      },
      connect: connectSummary,
    });
    assert.equal(missingPlatformPk.provider.connected, true);
    assert.equal(missingPlatformPk.provider.usable, false);
    assert.ok(missingPlatformPk.provider.problems.includes("A Stripe publishable key is required for embedded checkout."));
    assertNoLeaks(missingPlatformPk, [connectEnvBase.STRIPE_PLATFORM_TEST_SECRET_KEY, "acct_Connect123", ACCT_ID]);

    const disabledBanner = "Stripe has disabled charges. Review your account in the Stripe Dashboard.";
    const disabledView = buildPaymentsView({
      orgId: ORG_ID,
      settings,
      env: { ...connectEnvBase, STRIPE_PLATFORM_TEST_PUBLISHABLE_KEY: "pk_test_platform" },
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: "stripe",
        routes: [candidate({ stripeAccount: "acct_Connect123", connected: false, primary: ACCT_ID, primaryProvider: "stripe" })],
      },
      connect: { ...connectSummary, chargesEnabled: false, banner: disabledBanner },
    });
    assert.equal(disabledView.provider.usable, false);
    assert.deepEqual(disabledView.provider.problems, [disabledBanner]);
    assertNoLeaks(disabledView, ["acct_Connect123", "pk_test_platform", ACCT_ID]);
  });

  test("Non-Stripe providers (Adyen, Braintree, NMI) require an active checkout route and valid Adyen live prefix", async () => {
    const expLiveEnv = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1", ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
    const expEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
    const apiKey = "AQEadyen_" + randomBytes(8).toString("hex");
    const hmacKey = randomBytes(32).toString("hex");
    const adyenLive = expandSettings({
      "payments.primary": "adyen",
      "adyen.merchantAccount": "AdyenAcct",
      "adyen.clientKey": liveClient,
      "adyen.apiKey": apiKey,
      "adyen.hmacKey": hmacKey,
      "adyen.environment": "live",
      "adyen.livePrefix": "validprefix",
    });

    const adyenLocked = buildPaymentsView({
      orgId: ORG_ID,
      settings: adyenLive,
      env: { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" },
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: "adyen",
        routes: [candidate({ provider: "adyen", live: true, primary: ACCT_ID, primaryProvider: "adyen" })],
      },
    });
    assert.equal(adyenLocked.provider.usable, false);

    const adyenNoRoute = buildPaymentsView({
      orgId: ORG_ID,
      settings: adyenLive,
      env: expLiveEnv,
      routeState: NO_ROUTES,
    });
    assert.equal(adyenNoRoute.provider.connected, true);
    assert.equal(adyenNoRoute.provider.usable, false);
    assert.equal(adyenNoRoute.methods[0]!.enabled, false);
    assert.deepEqual(adyenNoRoute.provider.problems, ["No active Adyen payment account is registered for checkout."]);
    assertNoLeaks(adyenNoRoute, [apiKey, hmacKey, "AdyenAcct", liveClient]);

    const adyenWithRoute = buildPaymentsView({
      orgId: ORG_ID,
      settings: adyenLive,
      env: expLiveEnv,
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: "adyen",
        routes: [candidate({ provider: "adyen", live: true, primary: ACCT_ID, primaryProvider: "adyen" })],
      },
    });
    assert.equal(adyenWithRoute.provider.usable, true);
    assert.equal(adyenWithRoute.methods[0]!.enabled, true);
    assert.deepEqual(adyenWithRoute.provider.problems, []);
    assert.deepEqual(
      await checkoutConfigOutcome(checkoutDepsFor(expLiveEnv, adyenLive, paymentsFromSettings(adyenLive, expLiveEnv, [], ORG_ID))),
      { kind: "passed_config_gate" },
    );

    // Even if a malformed livePrefix bypassed expandSettings, providerReadiness and checkout both reject it.
    const rawBadAdyen: ShopSettings = {
      ...adyenLive,
      adyen: { ...adyenLive.adyen, livePrefix: "bad.prefix" },
    };
    const badPrefixReadiness = providerReadiness(rawBadAdyen, expLiveEnv).adyen;
    assert.equal(badPrefixReadiness.usable, false);
    assert.deepEqual(badPrefixReadiness.problems, ["A live account needs its live endpoint prefix."]);
    const badPrefixView = buildPaymentsView({
      orgId: ORG_ID,
      settings: rawBadAdyen,
      env: expLiveEnv,
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: "adyen",
        routes: [candidate({ provider: "adyen", live: true, primary: ACCT_ID, primaryProvider: "adyen" })],
      },
    });
    assert.equal(badPrefixView.provider.usable, false);
    assert.deepEqual(badPrefixView.provider.problems, ["A live account needs its live endpoint prefix."]);
    assertNoLeaks(badPrefixView, ["bad.prefix", apiKey, hmacKey]);

    // Braintree sandbox: unusable without a registered route, usable once registered.
    const btSettings = expandSettings({
      "payments.primary": "braintree",
      "braintree.merchantId": "btmerch",
      "braintree.merchantAccountId": "btacct",
      "braintree.publicKey": "btpub",
      "braintree.privateKey": "btpriv_" + randomBytes(6).toString("hex"),
      "braintree.environment": "sandbox",
    });
    const btNoRoute = buildPaymentsView({ orgId: ORG_ID, settings: btSettings, env: {}, routeState: NO_ROUTES });
    assert.equal(btNoRoute.provider.usable, false);
    assert.deepEqual(btNoRoute.provider.problems, ["No active Braintree payment account is registered for checkout."]);

    const btWithRoute = buildPaymentsView({
      orgId: ORG_ID,
      settings: btSettings,
      env: {},
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: null,
        routes: [candidate({ provider: "braintree", live: false })],
      },
    });
    assert.equal(btWithRoute.provider.usable, true);
    assert.deepEqual(btWithRoute.provider.problems, []);
    assert.deepEqual(
      btWithRoute.methods.find((m) => m.id === "gift_cards"),
      { id: "gift_cards", name: "Gift cards", enabled: false, detail: "Checkout gift cards require Stripe as the primary provider." },
    );

    const paypalView = buildPaymentsView({
      orgId: ORG_ID,
      settings: expandSettings({ "payments.primary": "paypal" }),
      env: {},
      routeState: NO_ROUTES,
    });
    assert.deepEqual(
      paypalView.methods.find((m) => m.id === "gift_cards"),
      { id: "gift_cards", name: "Gift cards", enabled: false, detail: "Checkout gift cards require Stripe as the primary provider." },
    );

    // NMI requires shops.default_payment_provider === "nmi" as well as an active route (matching checkout/start.ts).
    const nmiSettings = expandSettings({
      "payments.primary": "nmi",
      "nmi.securityKey": "nmisec_" + randomBytes(6).toString("hex"),
      "nmi.tokenizationKey": "nmitok",
      "nmi.webhookSigningKey": "nmiwhk",
      "nmi.environment": "sandbox",
    });
    const nmiWrongPrimary = buildPaymentsView({
      orgId: ORG_ID,
      settings: nmiSettings,
      env: expEnv,
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: null,
        routes: [candidate({ provider: "nmi", live: false })],
      },
    });
    assert.equal(nmiWrongPrimary.provider.usable, false);
    assert.deepEqual(nmiWrongPrimary.provider.problems, ["No active NMI payment account is registered for checkout."]);

    const nmiReady = buildPaymentsView({
      orgId: ORG_ID,
      settings: nmiSettings,
      env: expEnv,
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: "nmi",
        routes: [candidate({ provider: "nmi", live: false, primary: ACCT_ID, primaryProvider: "nmi" })],
      },
    });
    assert.equal(nmiReady.provider.usable, true);
    assert.deepEqual(nmiReady.provider.problems, []);
  });

  test("checkout decides the exact same as before across all providers and route constraints", async () => {
    const fakeStripe = {} as StripePort;
    const baseSettings = expandSettings({});
    const baseDeps = checkoutDepsFor({}, baseSettings, paymentsFromSettings(baseSettings, {}));

    // Invalid link (missing key) still refuses before the configuration check.
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, stripe: undefined }, { token: "tok", key: undefined }),
      { kind: "refused", reason: "invalid_link", message: "This checkout link is not valid." },
    );

    // Stripe Elements without publishable key -> not_configured; with publishable key -> proceeds.
    assert.equal(isStripeCheckoutReady({ stripe: fakeStripe, checkoutUi: "elements", stripePublishableKey: undefined }), false);
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, stripe: fakeStripe, checkoutUi: "elements", stripePublishableKey: undefined }),
      { kind: "not_configured" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, stripe: fakeStripe, checkoutUi: "elements", stripePublishableKey: "pk_test_123" }),
      { kind: "passed_config_gate" },
    );

    // Stripe Hosted without publishable key -> proceeds; without Stripe client -> not_configured.
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, stripe: fakeStripe, checkoutUi: "hosted", stripePublishableKey: undefined }),
      { kind: "passed_config_gate" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, stripe: undefined, checkoutUi: "hosted" }),
      { kind: "not_configured" },
    );

    // Non-Stripe primaries match core.ts exactly.
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, adyenPrimary: true, adyen: () => undefined }),
      { kind: "not_configured" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({
        ...baseDeps,
        adyenPrimary: true,
        adyen: () => ({ merchantAccount: "m", clientKey: testClient, apiKey: "a", hmacKey: "h", live: false }),
      }),
      { kind: "passed_config_gate" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, braintreePrimary: true, braintreeLive: undefined }),
      { kind: "not_configured" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, braintreePrimary: true, braintreeLive: false }),
      { kind: "passed_config_gate" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, paypalPrimary: true, paypal: undefined }),
      { kind: "not_configured" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({
        ...baseDeps,
        paypalPrimary: true,
        paypal: { accountId: ACCT_ID, clientId: "cid", live: false },
        registry: () => new Map(),
      }),
      { kind: "passed_config_gate" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({ ...baseDeps, hostedCardPrimary: "nmi", hostedCard: undefined }),
      { kind: "not_configured" },
    );
    assert.deepEqual(
      await checkoutConfigOutcome({
        ...baseDeps,
        hostedCardPrimary: "nmi",
        hostedCard: { provider: "nmi", live: false, tokenizationKey: "tok" },
        registry: () => new Map(),
      }),
      { kind: "passed_config_gate" },
    );

    // Shared route & primary-provider helpers preserve start.ts semantics.
    assert.equal(isPrimaryProviderAllowed("adyen", null, false), false);
    assert.equal(isPrimaryProviderAllowed("adyen", "adyen", false), true);
    assert.equal(isPrimaryProviderAllowed("nmi", null, true), false);
    assert.equal(isPrimaryProviderAllowed("nmi", "nmi", true), true);
    assert.equal(isPrimaryProviderAllowed("braintree", null, false), true);
    assert.equal(isPrimaryProviderAllowed("braintree", "stripe", false), false);
    assert.equal(isPrimaryProviderAllowed("stripe", null, false), true);
    assert.equal(isPrimaryProviderAllowed("stripe", "adyen", false), false);

    const stripeRoute = selectCandidateRoute([candidate({ stripeAccount: "acct_One" })], ORG_ID, "stripe", false, "USD");
    assert.ok(stripeRoute);
    assert.equal(stripeRouteBindingValid([candidate({ stripeAccount: "acct_One" })], stripeRoute, "acct_One"), true);
    assert.equal(stripeRouteBindingValid([candidate({ stripeAccount: "acct_One" })], stripeRoute, "acct_Other"), false);
    assert.equal(isCheckoutPaymentConfigured({ ...baseDeps, stripe: fakeStripe, checkoutUi: "elements", stripePublishableKey: undefined }), false);

    // Unified checkoutPaymentReadiness agrees with stripeLiveAllowed.
    const liveBlocked = checkoutPaymentReadiness({
      orgId: ORG_ID,
      deps: { ...baseDeps, stripe: fakeStripe, checkoutUi: "elements", stripePublishableKey: "pk_live_" + randomUUID().slice(0, 8), stripeLivemode: true, stripeLiveAllowed: () => false, paymentsShop: ORG_ID },
      currency: "USD",
      hasAccounts: false,
      primaryProvider: null,
      routes: [],
    });
    assert.equal(liveBlocked.usable, false);
    assert.equal(liveBlocked.liveBlocked, true);
  });

  test("routing rules make a store without a default account usable only when a rule target or eligible fallback can run in the same mode", () => {
    const sk = "sk_test_" + randomBytes(12).toString("hex");
    const pk = "pk_test_" + randomBytes(12).toString("hex");
    const adyenApi = "AQEadyen_" + randomBytes(8).toString("hex");
    const adyenHmac = randomBytes(32).toString("hex");
    const settings = expandSettings({
      "stripe.secretKey": sk,
      "stripe.publishableKey": pk,
      "adyen.merchantAccount": "AdyenTest",
      "adyen.clientKey": testClient,
      "adyen.apiKey": adyenApi,
      "adyen.hmacKey": adyenHmac,
      "adyen.environment": "test",
    });
    const ADYEN_TEST_MID = "01950000-0000-7000-8000-000000000010";
    const ADYEN_LIVE_MID = "01950000-0000-7000-8000-000000000011";
    const ADYEN_RETIRED_MID = "01950000-0000-7000-8000-000000000012";
    const STRIPE_UNCONNECTED_MID = "01950000-0000-7000-8000-000000000013";
    const routes: CheckoutCandidate[] = [
      candidate({ provider: "adyen", accountId: "01950000-0000-7000-8000-000000000020", merchantAccountId: ADYEN_TEST_MID, live: false, connected: false }),
      candidate({ provider: "adyen", accountId: "01950000-0000-7000-8000-000000000021", merchantAccountId: ADYEN_LIVE_MID, live: true, connected: false }),
      candidate({ provider: "adyen", accountId: "01950000-0000-7000-8000-000000000022", merchantAccountId: ADYEN_RETIRED_MID, live: false, retired: true, accepting: false, connected: false }),
      candidate({ provider: "stripe", accountId: "01950000-0000-7000-8000-000000000023", merchantAccountId: STRIPE_UNCONNECTED_MID, live: false, connected: false }),
    ];

    const isEligibleSpy = mock.method(routingHealth, "isEligible");
    const recordOutcomeSpy = mock.method(routingHealth, "recordOutcome");
    try {
      // No rule and no default Stripe account -> unusable.
      const noRule = buildPaymentsView({
        orgId: ORG_ID,
        settings,
        env: {},
        routeState: { currency: "USD", hasAccounts: true, primaryProvider: null, routes, rules: [] },
      });
      assert.equal(noRule.provider.usable, false);
      assert.deepEqual(noRule.provider.problems, ["This store does not have an active Stripe payment account for checkout."]);

      // Active rule with a usable target in the same mode and no default account -> usable, problems empty.
      const expEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
      const usableRule = buildPaymentsView({
        orgId: ORG_ID,
        settings,
        env: expEnv,
        routeState: {
          currency: "USD",
          hasAccounts: true,
          primaryProvider: null,
          routes,
          rules: [{ primary: ADYEN_TEST_MID, fallbacks: [] }],
        },
      });
      assert.equal(usableRule.provider.usable, true);
      assert.deepEqual(usableRule.provider.problems, []);
      assertNoLeaks(usableRule, [sk, pk, adyenApi, adyenHmac, ADYEN_TEST_MID]);

      // Rule whose primary target is retired -> unusable (even when a fallback is active, matching checkoutRoute).
      const retiredTarget = buildPaymentsView({
        orgId: ORG_ID,
        settings,
        env: expEnv,
        routeState: {
          currency: "USD",
          hasAccounts: true,
          primaryProvider: null,
          routes,
          rules: [{ primary: ADYEN_RETIRED_MID, fallbacks: [ADYEN_TEST_MID] }],
        },
      });
      assert.equal(retiredTarget.provider.usable, false);
      assert.deepEqual(retiredTarget.provider.problems, ["This store does not have an active Stripe payment account for checkout."]);

      // Rule whose target is in the other mode (live target on test shop) -> unusable.
      const wrongMode = buildPaymentsView({
        orgId: ORG_ID,
        settings,
        env: expEnv,
        routeState: {
          currency: "USD",
          hasAccounts: true,
          primaryProvider: null,
          routes,
          rules: [{ primary: ADYEN_LIVE_MID, fallbacks: [] }],
        },
      });
      assert.equal(wrongMode.provider.usable, false);

      // Active primary in other mode with an eligible fallback in the shop's mode -> usable (checkoutRoute includes fallbacks when primary is active).
      const eligibleFallback = buildPaymentsView({
        orgId: ORG_ID,
        settings,
        env: expEnv,
        routeState: {
          currency: "USD",
          hasAccounts: true,
          primaryProvider: null,
          routes,
          rules: [{ primary: ADYEN_LIVE_MID, fallbacks: [ADYEN_TEST_MID] }],
        },
      });
      assert.equal(eligibleFallback.provider.usable, true);
      assert.deepEqual(eligibleFallback.provider.problems, []);

      // Rule targeting an unconnected Stripe account -> unusable.
      const unconnectedStripe = buildPaymentsView({
        orgId: ORG_ID,
        settings,
        env: {},
        routeState: {
          currency: "USD",
          hasAccounts: true,
          primaryProvider: null,
          routes,
          rules: [{ primary: STRIPE_UNCONNECTED_MID, fallbacks: [] }],
        },
      });
      assert.equal(unconnectedStripe.provider.usable, false);

      // Primary configuration gate (isCheckoutPaymentConfigured) still runs first: missing Stripe publishable key stays unusable even with a usable rule.
      const missingPkWithRule = buildPaymentsView({
        orgId: ORG_ID,
        settings: expandSettings({
          "stripe.secretKey": sk,
          "adyen.merchantAccount": "AdyenTest",
          "adyen.clientKey": testClient,
          "adyen.apiKey": adyenApi,
          "adyen.hmacKey": adyenHmac,
          "adyen.environment": "test",
        }),
        env: expEnv,
        routeState: {
          currency: "USD",
          hasAccounts: true,
          primaryProvider: null,
          routes,
          rules: [{ primary: ADYEN_TEST_MID, fallbacks: [] }],
        },
      });
      assert.equal(missingPkWithRule.provider.usable, false);
      assert.deepEqual(missingPkWithRule.provider.problems, ["Save your Stripe publishable key for embedded checkout."]);

      // Non-Stripe primary with no default account becomes usable via an active rule in the same mode.
      const btSettings = expandSettings({
        "payments.primary": "braintree",
        "braintree.merchantId": "btmerch",
        "braintree.merchantAccountId": "btacct",
        "braintree.publicKey": "btpub",
        "braintree.privateKey": "btpriv_" + randomBytes(6).toString("hex"),
        "braintree.environment": "sandbox",
      });
      const btMid = "01950000-0000-7000-8000-000000000030";
      const btRuleView = buildPaymentsView({
        orgId: ORG_ID,
        settings: btSettings,
        env: {},
        routeState: {
          currency: "USD",
          hasAccounts: true,
          primaryProvider: "stripe",
          routes: [candidate({ provider: "braintree", merchantAccountId: btMid, live: false, connected: false })],
          rules: [{ primary: btMid, fallbacks: [] }],
        },
      });
      assert.equal(btRuleView.provider.usable, true);
      assert.deepEqual(btRuleView.provider.problems, []);
      assert.equal(hasFollowableCheckoutRule(routes, [{ primary: ADYEN_TEST_MID, fallbacks: [] }], { adyen: false }, false), true);
      assert.equal(hasFollowableCheckoutRule(routes, [{ primary: ADYEN_TEST_MID, fallbacks: [] }], { adyen: false }, true), false);

      // Reading usability must never mutate routingHealth circuit-breaker records.
      assert.equal(isEligibleSpy.mock.callCount(), 0);
      assert.equal(recordOutcomeSpy.mock.callCount(), 0);
    } finally {
      isEligibleSpy.mock.restore();
      recordOutcomeSpy.mock.restore();
    }
  });

  test("checkoutPaymentReadiness blocks PayPal and Braintree when taxMode !== 'none' while keeping Stripe usable", () => {
    const baseDeps = checkoutDepsFor({}, expandSettings({}), paymentsFromSettings(expandSettings({}), {}, [], ORG_ID));
    const paypalDeps = {
      ...baseDeps,
      paypalPrimary: true,
      paypal: { accountId: ACCT_ID, clientId: "cid", live: false },
      registry: () => new Map(),
      paymentsShop: ORG_ID,
    };
    const paypalRoute = [candidate({ provider: "paypal", live: false, connected: false, primary: ACCT_ID, primaryProvider: "paypal" })];
    const paypalNoTax = checkoutPaymentReadiness({
      orgId: ORG_ID, deps: paypalDeps, currency: "USD", hasAccounts: true, primaryProvider: "paypal", routes: paypalRoute, taxMode: "none",
    });
    assert.equal(paypalNoTax.usable, true);
    assert.equal(paypalNoTax.taxBlocked, false);

    const paypalWithTax = checkoutPaymentReadiness({
      orgId: ORG_ID, deps: paypalDeps, currency: "USD", hasAccounts: true, primaryProvider: "paypal", routes: paypalRoute, taxMode: "stripe_tax",
    });
    assert.equal(paypalWithTax.usable, false);
    assert.equal(paypalWithTax.taxBlocked, true);
    assert.equal(paypalWithTax.routeOk, true);

    const braintreeDeps = { ...baseDeps, braintreePrimary: true, braintreeLive: false, paymentsShop: ORG_ID };
    const btRoute = [candidate({ provider: "braintree", live: false, connected: false, primary: ACCT_ID, primaryProvider: "braintree" })];
    const btWithTax = checkoutPaymentReadiness({
      orgId: ORG_ID, deps: braintreeDeps, currency: "USD", hasAccounts: true, primaryProvider: "braintree", routes: btRoute, taxMode: "stripe_tax",
    });
    assert.equal(btWithTax.usable, false);
    assert.equal(btWithTax.taxBlocked, true);

    const stripeWithTax = checkoutPaymentReadiness({
      orgId: ORG_ID,
      deps: { ...baseDeps, stripe: {} as StripePort, checkoutUi: "hosted", stripeLivemode: false, paymentsShop: ORG_ID },
      currency: "USD",
      hasAccounts: false,
      primaryProvider: null,
      routes: [],
      taxMode: "stripe_tax",
    });
    assert.equal(stripeWithTax.usable, true);
    assert.equal(stripeWithTax.taxBlocked, false);

    const btTaxSettings = expandSettings({
      "payments.primary": "braintree",
      "commerce.taxMode": "stripe_tax",
      "braintree.environment": "sandbox",
      "braintree.merchantId": "bt-m",
      "braintree.merchantAccountId": "bt-ma",
      "braintree.publicKey": "bt-pk",
      "braintree.privateKey": "bt-sk",
    });
    const btTaxView = buildPaymentsView({
      orgId: ORG_ID,
      settings: btTaxSettings,
      env: {},
      routeState: {
        currency: "USD",
        hasAccounts: true,
        primaryProvider: "braintree",
        routes: [candidate({ provider: "braintree", live: false, connected: false, primary: ACCT_ID, primaryProvider: "braintree" })],
      },
    });
    assert.equal(btTaxView.provider.usable, false);
    assert.ok(btTaxView.provider.problems.some((p) => p.includes("automatic tax is enabled")));
  });
});
