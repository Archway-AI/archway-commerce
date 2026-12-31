import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { scanEnvClassification } from "./env-classification.ts";
import { sourceFiles } from "./files.ts";
import { ARCHWAY_SETTING_GROUPS, DEPLOYMENT_ENV, PAYMENT_SETTING_VALUES, SECRET_FIELDS, SETTING_FIELDS, SHOP_ENV, expandSettings, ignoredReason, isNonRecurringLineAttributeKeys, liveRateTimeoutMs, parseNonRecurringLineAttributeKeys, publicSettingsFields, rateCarrierIds, settingsFromEnv, shopSettings, useSettingsSource } from "./settings.ts";
import { settingsPatch } from "./admin.ts";

const A = "00000000-0000-4000-8000-0000000000a1";
const B = "00000000-0000-4000-8000-0000000000b2";

test("shipping credentials are sealed only and tracking uses a supported provider", () => {
  assert.deepEqual(settingsFromEnv({}).shipping, {});
  for (const trackingProvider of ["none", "shipengine", "easypost", "archway_shipping"]) {
    const shipping = { trackingProvider };
    assert.deepEqual(expandSettings(settingsPatch({ shipping })).shipping, shipping);
  }
  assert.throws(() => settingsPatch({ shipping: { trackingProvider: "other" } }), /Expected none, shipengine, easypost or archway_shipping/);
  assert.equal(ignoredReason("shipping.trackingProvider", "other"), "invalid");
  assert.deepEqual(expandSettings({ "shipping.trackingProvider": "other" }).shipping, {});
  const credentials = [
    "shipengineApiKey", "shipengineWebhookSecret", "easypostApiKey", "easypostWebhookSecret",
    "shipbobToken", "shipbobWebhookSecret", "shipstationApiKey", "shipstationApiSecret", "shipstationWebhookToken", "shipstationWebhookSecret",
    "archwayManagedApiKey",
  ];
  assert.deepEqual([...SETTING_FIELDS].filter(name => name.startsWith("shipping.")), [
    "shipping.trackingProvider", "shipping.shipbobChannelId", "shipping.shipbobShippingMethod", "shipping.shipbobEnvironment", "shipping.rateProvider", "shipping.rateCarrierIds", "shipping.liveRateTimeoutMs",
  ]);
  assert.deepEqual([...SECRET_FIELDS].filter(name => name.startsWith("shipping.")).sort(), credentials.map(field => "shipping." + field).sort());
  for (const field of credentials) {
    const name = "shipping." + field;
    assert.throws(() => settingsPatch({ shipping: { [field]: "value" } }), /Unknown public setting/);
    assert.deepEqual(expandSettings({ [name]: "value" }).shipping, { [field]: "value" });
    assert.equal(publicSettingsFields({ settings: { [name]: "value" }, currency: "USD", taxMode: "none" })[name], undefined);
  }
});

test("ShipBob's channel and shipping method are plain settings, checked before they are stored and when they are read", () => {
  const shipping = { shipbobChannelId: "12345", shipbobShippingMethod: "Express" };
  assert.deepEqual(expandSettings(settingsPatch({ shipping })).shipping, shipping);
  for (const shipbobChannelId of ["12 34", "1\r\nx-evil: 1", "a/b", "1".repeat(65)]) {
    assert.throws(() => settingsPatch({ shipping: { shipbobChannelId } }), /channel id/);
    assert.equal(ignoredReason("shipping.shipbobChannelId", shipbobChannelId), "invalid");
  }
  assert.throws(() => settingsPatch({ shipping: { shipbobShippingMethod: "x".repeat(101) } }), /up to 100 characters/);
  assert.deepEqual(expandSettings({ "shipping.shipbobChannelId": "x y", "shipping.shipbobShippingMethod": "x".repeat(101) }).shipping, {});
});

test("ShipBob's environment is a plain sandbox or production setting, unset for existing shops, validated like other provider environments", () => {
  assert.equal(settingsFromEnv({}).shipping.shipbobEnvironment, undefined);
  assert.equal(expandSettings({}).shipping.shipbobEnvironment, undefined);
  assert.deepEqual(PAYMENT_SETTING_VALUES["shipping.shipbobEnvironment"], PAYMENT_SETTING_VALUES["nmi.environment"]);
  for (const shipbobEnvironment of ["sandbox", "production"]) {
    assert.deepEqual(expandSettings(settingsPatch({ shipping: { shipbobEnvironment } })).shipping, { shipbobEnvironment });
    assert.equal(ignoredReason("shipping.shipbobEnvironment", shipbobEnvironment), null);
  }
  for (const shipbobEnvironment of ["live", "test", "Sandbox", " sandbox", ""]) {
    assert.throws(() => settingsPatch({ shipping: { shipbobEnvironment } }), shipbobEnvironment ? /Expected sandbox, production/ : /nonempty/, shipbobEnvironment);
    assert.equal(ignoredReason("shipping.shipbobEnvironment", shipbobEnvironment), "invalid");
    assert.deepEqual(expandSettings({ "shipping.shipbobEnvironment": shipbobEnvironment }).shipping, {});
  }
  assert.ok(!SECRET_FIELDS.has("shipping.shipbobEnvironment"));
  assert.equal(publicSettingsFields({ settings: { "shipping.shipbobEnvironment": "sandbox" }, currency: "USD", taxMode: "none" })["shipping.shipbobEnvironment"], "sandbox");
});

test("live carrier rate settings are plain, checked before they are stored and when they are read, and reuse the sealed provider keys", () => {
  const shipping = { rateProvider: "shipengine", rateCarrierIds: "se-123,se_456", liveRateTimeoutMs: "900" };
  assert.deepEqual(expandSettings(settingsPatch({ shipping })).shipping, shipping);
  assert.deepEqual(rateCarrierIds("se-123,,se_456 "), ["se-123", "se_456"]);
  for (const rateProvider of ["fedex", "SHIPENGINE"]) {
    assert.throws(() => settingsPatch({ shipping: { rateProvider } }), /none, shipengine, easypost or archway_shipping/);
    assert.equal(ignoredReason("shipping.rateProvider", rateProvider), "invalid");
  }
  const tooMany = Array.from({ length: 21 }, (_, i) => `ca_${i}`).join(",");
  for (const rateCarrierIds of ["se 1", "se-1;drop", "x".repeat(501), tooMany, ",,,", "se-1\r\nx: 1"]) {
    assert.throws(() => settingsPatch({ shipping: { rateCarrierIds } }), /carrier account ids/, rateCarrierIds);
    assert.equal(ignoredReason("shipping.rateCarrierIds", rateCarrierIds), "invalid");
  }
  assert.equal(ignoredReason("shipping.rateCarrierIds", Array.from({ length: 20 }, (_, i) => `ca_${i}`).join(",")), null);
  for (const liveRateTimeoutMs of ["0", "-5", "1.5", "abc", "01500"]) assert.equal(ignoredReason("shipping.liveRateTimeoutMs", liveRateTimeoutMs), "invalid");
  assert.deepEqual(["50", "200", "1500", "2999", "3000", "999999"].map(liveRateTimeoutMs), [200, 200, 1500, 2999, 3000, 3000]);
  assert.equal(liveRateTimeoutMs(undefined), 1500);
  assert.equal(liveRateTimeoutMs("junk"), 1500);
  assert.deepEqual(expandSettings({ "shipping.rateProvider": "ups", "shipping.rateCarrierIds": "a b", "shipping.liveRateTimeoutMs": "0" }).shipping, {});
  // No new secret: the provider keys are the sealed tracking keys.
  assert.ok(![...SECRET_FIELDS].some((name) => /rate/i.test(name)));
});

test("every shop variable lands in exactly one settings field, and no other variable does", () => {
  const env = Object.fromEntries(SHOP_ENV.map((name) => [name, `value-of-${name}`]));
  env.BRAINTREE_ENVIRONMENT = "production";
  env.BRAINTREE_THREE_D_SECURE = "required";
  env.BRAINTREE_FASTLANE_ENABLED = "true";
  env.BRAINTREE_FASTLANE_DOMAINS = "example.com";
  env.PAYMENTS_CAPTURE_METHOD = "manual";
  env.PAYMENTS_PRIMARY_PROVIDER = "nmi";
  env.NMI_ENVIRONMENT = "sandbox";
  env.AUTHORIZENET_ENVIRONMENT = "production";
  env.AUTHORIZENET_SIGNATURE_KEY = "aB".repeat(64);
  env.ADYEN_ENVIRONMENT = "live";
  env.AVALARA_ENVIRONMENT = "sandbox";
  env.ANROK_ENVIRONMENT = "production";
  env.ZONOS_ENVIRONMENT = "sandbox";
  env.SIGNIFYD_ENVIRONMENT = "sandbox";
  env.NOFRAUD_ENVIRONMENT = "production";
  env.FRAUD_PROVIDER = "nofraud";
  env.FRAUD_HOLD_UNTIL_DECISION = "true";
  env.FRAUD_PRE_AUTH_ENABLED = "1";
  env.FRAUD_PRE_AUTH_TIMEOUT_MS = "1500";
  env.FRAUD_PRE_AUTH_REVIEW = "allow_and_hold";
  env.FRAUD_PRE_AUTH_FAIL_MODE = "closed";
  env.FRAUD_DECLINE_ACTION = "hold_only";
  env.EMAIL_BACK_IN_STOCK_DELIVERY = "external";
  env.SUBSCRIPTIONS_BILLING_AUTHORITY = "external";
  env.SUBSCRIPTIONS_PORTAL_URL = "https://subs.example.com/portal";
  env.SUBSCRIPTIONS_NON_RECURRING_LINE_ATTRIBUTES = "_checkout_binding,_one_time_code";
  const settings = settingsFromEnv({ ...env, ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1", DATABASE_URL: "postgres://x", CRON_SECRET: "cron" });
  const { landedCost, checkout: { expressButtonsEnabled, tippingEnabled, tippingCustomEnabled, tippingPresets, tippingMaxBps, ...checkout }, ...other } = settings;
  assert.equal(expressButtonsEnabled, true);
  assert.deepEqual([tippingEnabled, tippingCustomEnabled, tippingPresets, tippingMaxBps], [false, true, [500, 1000, 1500], 5000]);
  const fromEnvironment = { ...other, checkout };
  assert.deepEqual(landedCost, settingsFromEnv({}).landedCost);
  const found = Object.values(fromEnvironment).flatMap(group => Object.values(group)).filter(value => value !== undefined);
  assert.deepEqual(found.sort(), Object.values({ ...env, BRAINTREE_FASTLANE_ENABLED: true, BRAINTREE_FASTLANE_DOMAINS: ["example.com"] }).sort());

  const locked = settingsFromEnv(env);
  assert.equal(locked.payments.primary, undefined);
  assert.equal(locked.fraud.provider, undefined);
  assert.deepEqual(locked.adyen, { merchantAccount: undefined, clientKey: undefined, apiKey: undefined, hmacKey: undefined, environment: undefined, livePrefix: undefined });
  assert.deepEqual(locked.nmi, { securityKey: undefined, tokenizationKey: undefined, webhookSigningKey: undefined, environment: undefined });
  assert.deepEqual(locked.authorizenet, { apiLoginId: undefined, transactionKey: undefined, clientKey: undefined, signatureKey: undefined, environment: undefined });
  assert.deepEqual(locked.avalara, { accountId: undefined, licenseKey: undefined, companyCode: undefined, environment: undefined });
  assert.deepEqual(locked.anrok, { apiKey: undefined, environment: undefined });
  assert.deepEqual(locked.zonos, { apiToken: undefined, accountNumber: undefined, environment: undefined });
  assert.deepEqual(locked.signifyd, { apiKey: undefined, environment: undefined });
  assert.deepEqual(locked.nofraud, { apiKey: undefined, webhookSecret: undefined, environment: undefined });
  assert.equal(locked.braintree.environment, "production");
  assert.equal(locked.stripe.secretKey, "value-of-STRIPE_SECRET_KEY");
});

test("tipping settings accept only bounded distinct integer basis points", () => {
  const checkout = { tippingEnabled: true, tippingPresets: [1, 250, 1000, 5000], tippingCustomEnabled: false, tippingMaxBps: 2500, tippingLabel: "Thanks!" };
  const saved = expandSettings(settingsPatch({ checkout })).checkout;
  assert.deepEqual(saved, { ...expandSettings({}).checkout, ...checkout });
  assert.ok(Object.isFrozen(saved.tippingPresets));
  for (const tippingPresets of [[], [1, 2, 3, 4, 5], [1, 1], [-1], [0], [5001], [1.5], ["500"], [true], {}, "500,1000"]) {
    assert.throws(() => settingsPatch({ checkout: { tippingPresets } }), /Expected/);
  }
  for (const invalid of [{ tippingEnabled: 1 }, { tippingCustomEnabled: "yes" }, { tippingLabel: "x".repeat(81) }, { tippingMaxBps: 0 }, { tippingMaxBps: 5001 }]) {
    assert.throws(() => settingsPatch({ checkout: invalid }), /Expected/);
  }
});

test("storefront express buttons default on and accept a validated wallet list", () => {
  assert.equal(expandSettings({}).checkout.expressButtonsEnabled, true);
  assert.equal(expandSettings({}).checkout.expressWallets, undefined);
  for (const expressWallets of [["apple_pay", "link"], "apple_pay, link,apple_pay"]) {
    const patch = settingsPatch({ checkout: { expressButtonsEnabled: false, expressWallets } });
    assert.deepEqual(patch, { "checkout.expressButtonsEnabled": "false", "checkout.expressWallets": "apple_pay,link" });
    const { checkout } = expandSettings(patch);
    assert.equal(checkout.expressButtonsEnabled, false);
    assert.deepEqual(checkout.expressWallets, ["apple_pay", "link"]);
    assert.ok(Object.isFrozen(checkout.expressWallets));
  }
  const stored = { "checkout.expressButtonsEnabled": false, "checkout.expressWallets": ["google_pay", "fastlane"] };
  assert.deepEqual(expandSettings(stored).checkout.expressWallets, ["google_pay", "fastlane"]);
  assert.equal(expandSettings(stored).checkout.expressButtonsEnabled, false);
  const fields = publicSettingsFields({ settings: stored, currency: "USD", taxMode: "none" });
  assert.equal(fields["checkout.expressWallets"], "google_pay,fastlane");
  assert.equal(fields["checkout.expressButtonsEnabled"], "false");
  for (const expressWallets of ["", [], null]) {
    assert.equal(settingsPatch({ checkout: { expressWallets } })["checkout.expressWallets"], null);
  }
  for (const expressWallets of ["link,unknown", ["paypal", 1], ["paypal,venmo"], {}]) {
    assert.throws(() => settingsPatch({ checkout: { expressWallets } }), /Expected/);
  }
  assert.throws(() => settingsPatch({ checkout: { expressButtonsEnabled: "on" } }), /Expected/);
  assert.equal(expandSettings({ "checkout.expressWallets": "unknown" }).checkout.expressButtonsEnabled, false);
});

test("capture settings allow only supported methods and default to automatic", () => {
  assert.equal(expandSettings({}).payments.captureMethod, "automatic");
  for (const captureMethod of ["automatic", "manual", "manual_on_fulfill"]) {
    assert.equal(expandSettings(settingsPatch({ payments: { captureMethod } })).payments.captureMethod, captureMethod);
    assert.equal(settingsFromEnv({ PAYMENTS_CAPTURE_METHOD: captureMethod }).payments.captureMethod, captureMethod);
  }
  assert.throws(() => settingsPatch({ payments: { captureMethod: "later" } }));
  assert.equal(expandSettings({ "payments.captureMethod": "later" }).payments.captureMethod, "automatic");
});

test("Fastlane is opt-in and only accepts registrable roots at both settings boundaries", () => {
  for (const value of [undefined, "", "on", "TRUE", "true ", "0", "1", "true"]) {
    const enabled = value === "1" || value === "true";
    assert.equal(settingsFromEnv({ BRAINTREE_FASTLANE_ENABLED: value }).braintree.fastlaneEnabled, enabled);
    assert.equal(expandSettings({ "braintree.fastlaneEnabled": value }).braintree.fastlaneEnabled, enabled);
  }
  const domains = "shop.co.uk,example.com,shop.co.uk,shop.github.io,www.ck";
  const expected = ["shop.co.uk", "example.com", "shop.github.io", "www.ck"];
  assert.deepEqual(settingsFromEnv({ BRAINTREE_FASTLANE_DOMAINS: domains }).braintree.fastlaneDomains, expected);
  const patch = settingsPatch({ braintree: { fastlaneEnabled: "true", fastlaneDomains: domains } });
  assert.deepEqual(expandSettings(patch).braintree.fastlaneDomains, expected);
  for (const value of ["", "co.uk", "github.io", "foo.ck", "foo.localhost", "a.shop.co.uk", "Example.com", "a.com,", "a.com,,b.com",
    "127.0.0.1", "[::1]", "https://example.com", "example.com/", "*.example.com", "example.com:80", ".example.com", "example.com.",
    "a..com", "\u0430.com", "-a.com", "a-.com", "a_b.com", "x".repeat(64) + ".com"]) {
    assert.throws(() => settingsFromEnv({ BRAINTREE_FASTLANE_DOMAINS: value }), /BRAINTREE_FASTLANE_DOMAINS/, value);
    assert.throws(() => settingsPatch({ braintree: { fastlaneDomains: value } }), /Expected/, value);
    assert.equal(expandSettings({ ...patch, "braintree.fastlaneDomains": value }).braintree.fastlaneEnabled, false);
  }
});

test("the Venmo profile id is an optional public Braintree identifier, checked from the environment, the admin and the stored row", async () => {
  const { braintreeCredentials } = await import("./payments.ts");
  const id = "1953896702662410263";
  assert.equal(settingsFromEnv({}).braintree.venmoProfileId, undefined);
  assert.equal(settingsFromEnv({ BRAINTREE_VENMO_PROFILE_ID: id }).braintree.venmoProfileId, id);
  assert.equal(settingsFromEnv({ BRAINTREE_VENMO_PROFILE_ID: `  ${id}\n` }).braintree.venmoProfileId, id);
  assert.equal(settingsFromEnv({ BRAINTREE_VENMO_PROFILE_ID: "   " }).braintree.venmoProfileId, undefined);
  assert.ok(SETTING_FIELDS.has("braintree.venmoProfileId"));
  assert.ok(!SECRET_FIELDS.has("braintree.venmoProfileId"));
  assert.deepEqual(expandSettings(settingsPatch({ braintree: { venmoProfileId: id } })).braintree.venmoProfileId, id);
  for (const value of ["bad id", "a\u0000b", "a\r\nb", "x".repeat(65), "id;drop", "<id>", "\u0430bc"]) {
    assert.throws(() => settingsFromEnv({ BRAINTREE_VENMO_PROFILE_ID: value }), /BRAINTREE_VENMO_PROFILE_ID/, value);
    assert.throws(() => settingsPatch({ braintree: { venmoProfileId: value } }), /Expected/, value);
    assert.equal(ignoredReason("braintree.venmoProfileId", value), "invalid", value);
    assert.equal(expandSettings({ "braintree.venmoProfileId": value }).braintree.venmoProfileId, undefined);
  }
  assert.equal(ignoredReason("braintree.venmoProfileId", ` ${id}`), "invalid");
  const base = { merchantId: "m", merchantAccountId: "a", publicKey: "p", privateKey: "k", environment: "sandbox" };
  const settings = settingsFromEnv({});
  assert.equal(braintreeCredentials({ ...settings, braintree: base })?.venmoProfileId, undefined);
  assert.ok(!Object.hasOwn(braintreeCredentials({ ...settings, braintree: base })!, "venmoProfileId"));
  assert.equal(braintreeCredentials({ ...settings, braintree: { ...base, venmoProfileId: id } })?.venmoProfileId, id);
});

test("provider environments accept only the provider's own modes and ignore unknown values", () => {
  for (const mode of ["production", "sandbox", "live", "test", "typo", ""]) {
    const settings = settingsFromEnv({ ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1", BRAINTREE_ENVIRONMENT: mode, NMI_ENVIRONMENT: mode, AUTHORIZENET_ENVIRONMENT: mode, ADYEN_ENVIRONMENT: mode, AVALARA_ENVIRONMENT: mode, ANROK_ENVIRONMENT: mode, ZONOS_ENVIRONMENT: mode, SIGNIFYD_ENVIRONMENT: mode, NOFRAUD_ENVIRONMENT: mode });
    for (const provider of [settings.braintree, settings.nmi, settings.authorizenet, settings.avalara, settings.anrok, settings.zonos, settings.signifyd, settings.nofraud]) {
      assert.equal(provider.environment, ["production", "sandbox"].includes(mode) ? mode : undefined);
    }
    assert.equal(settings.adyen.environment, ["live", "test"].includes(mode) ? mode : undefined);
  }
});

test("the simulator flag, deployment name and origin stay outside shop settings", () => {
  const deployment = {
    ARCHWAY_ENV: "loadtest", ARCHWAY_LOADTEST_FAKE_STRIPE: "1", ARCHWAY_FAKE_STRIPE_URL: "http://127.0.0.1:4242",
  };
  assert.deepEqual(settingsFromEnv(deployment), settingsFromEnv({}));
});

test("unscoped readers never inherit another shop's process settings", () => {
  const before = process.env.CHECKOUT_UI;
  try {
    process.env.CHECKOUT_UI = "hosted";
    assert.equal(shopSettings(A).checkout.ui, undefined);
    assert.equal(shopSettings(B).checkout.ui, undefined);
  } finally {
    if (before === undefined) delete process.env.CHECKOUT_UI; else process.env.CHECKOUT_UI = before;
  }
});

test("a source can answer per org, and putting the old one back restores empty defaults", () => {
  const restore = useSettingsSource((orgId) => settingsFromEnv({ STRIPE_SECRET_KEY: orgId === A ? "sk_test_a" : "sk_test_b", ARCHWAY_STOREFRONT_URL: `https://${orgId}.example` }));
  try {
    assert.equal(shopSettings(A).stripe.secretKey, "sk_test_a");
    assert.equal(shopSettings(B).stripe.secretKey, "sk_test_b");
    assert.equal(shopSettings(B).urls.storefrontUrl, `https://${B}.example`);
  } finally {
    restore();
  }
  assert.equal(shopSettings(A).stripe.secretKey, undefined);
});

describe("no code outside src/shop reads an environment variable that varies by shop", () => {
  const findings = scanEnvClassification(sourceFiles("src", "scripts"), SHOP_ENV, DEPLOYMENT_ENV);
  for (const rule of ["shop-env-bypass", "unclassified-env", "unused-env"] as const) {
    test(rule, () => assert.deepEqual(findings.filter(f => f.rule === rule), []));
  }
});

test("subscriptions billing authority and non-recurring line attribute keys are validated across env, admin patch, and stored rows", () => {
  assert.equal(settingsFromEnv({}).subscriptions.billingAuthority, undefined);
  assert.equal(settingsFromEnv({ SUBSCRIPTIONS_BILLING_AUTHORITY: "commerce" }).subscriptions.billingAuthority, "commerce");
  assert.equal(settingsFromEnv({ SUBSCRIPTIONS_BILLING_AUTHORITY: "external" }).subscriptions.billingAuthority, "external");
  assert.equal(settingsFromEnv({ SUBSCRIPTIONS_BILLING_AUTHORITY: "bogus" }).subscriptions.billingAuthority, undefined);
  assert.equal(ignoredReason("subscriptions.billingAuthority", "external"), null);
  assert.equal(ignoredReason("subscriptions.billingAuthority", "bogus"), "invalid");
  assert.deepEqual(
    expandSettings(settingsPatch({ subscriptions: { billingAuthority: "external" } })).subscriptions.billingAuthority,
    "external",
  );
  assert.throws(() => settingsPatch({ subscriptions: { billingAuthority: "bogus" } }), /Expected/);

  assert.equal(settingsFromEnv({}).subscriptions.nonRecurringLineAttributeKeys, undefined);
  assert.equal(
    settingsFromEnv({ SUBSCRIPTIONS_NON_RECURRING_LINE_ATTRIBUTES: " _custom_binding , Gift Token , _custom_binding " }).subscriptions.nonRecurringLineAttributeKeys,
    "_custom_binding,Gift Token",
  );
  assert.deepEqual(parseNonRecurringLineAttributeKeys("_a, Custom Key, _a"), ["_a", "Custom Key"]);
  assert.equal(isNonRecurringLineAttributeKeys("_custom_binding,Gift Token"), true);
  assert.equal(ignoredReason("subscriptions.nonRecurringLineAttributeKeys", "_a, Gift Token"), null);
  assert.deepEqual(
    settingsPatch({ subscriptions: { nonRecurringLineAttributeKeys: " _a , Gift Token , _a " } }),
    { "subscriptions.nonRecurringLineAttributeKeys": "_a,Gift Token" },
  );
  assert.deepEqual(
    expandSettings(settingsPatch({ subscriptions: { nonRecurringLineAttributeKeys: " _a , Gift Token , _a " } })).subscriptions.nonRecurringLineAttributeKeys,
    "_a,Gift Token",
  );
  for (const bad of ["", "   ", "a,,b", "a\nb", "a\u0000b", "x".repeat(201), Array.from({ length: 51 }, (_, i) => `k${i}`).join(",")]) {
    assert.equal(isNonRecurringLineAttributeKeys(bad), false, bad);
    assert.equal(ignoredReason("subscriptions.nonRecurringLineAttributeKeys", bad), "invalid", bad);
    assert.equal(settingsFromEnv({ SUBSCRIPTIONS_NON_RECURRING_LINE_ATTRIBUTES: bad }).subscriptions.nonRecurringLineAttributeKeys, undefined, bad);
    assert.throws(() => settingsPatch({ subscriptions: { nonRecurringLineAttributeKeys: bad } }), /Expected/, bad);
  }
});

test("email.backInStockDelivery and subscriptions.portalUrl are validated across env, admin patch, and stored rows", () => {
  assert.equal(settingsFromEnv({}).email.backInStockDelivery, undefined);
  assert.equal(settingsFromEnv({ EMAIL_BACK_IN_STOCK_DELIVERY: "commerce" }).email.backInStockDelivery, "commerce");
  assert.equal(settingsFromEnv({ EMAIL_BACK_IN_STOCK_DELIVERY: "external" }).email.backInStockDelivery, "external");
  assert.equal(settingsFromEnv({ EMAIL_BACK_IN_STOCK_DELIVERY: "campaigns" }).email.backInStockDelivery, undefined);
  assert.equal(ignoredReason("email.backInStockDelivery", "commerce"), null);
  assert.equal(ignoredReason("email.backInStockDelivery", "external"), null);
  assert.equal(ignoredReason("email.backInStockDelivery", "campaigns"), "invalid");
  assert.equal(expandSettings(settingsPatch({ email: { backInStockDelivery: "external" } })).email.backInStockDelivery, "external");
  assert.throws(() => settingsPatch({ email: { backInStockDelivery: "campaigns" } }), /Expected/);
  assert.ok(SETTING_FIELDS.has("email.backInStockDelivery"));
  assert.ok(!SECRET_FIELDS.has("email.backInStockDelivery"));
  assert.ok(SHOP_ENV.includes("EMAIL_BACK_IN_STOCK_DELIVERY"));

  const validPortal = "https://subs.example.com/portal?shop=acme";
  assert.equal(settingsFromEnv({}).subscriptions.portalUrl, undefined);
  assert.equal(settingsFromEnv({ SUBSCRIPTIONS_PORTAL_URL: validPortal }).subscriptions.portalUrl, validPortal);
  assert.equal(ignoredReason("subscriptions.portalUrl", validPortal), null);
  assert.equal(expandSettings(settingsPatch({ subscriptions: { portalUrl: validPortal } })).subscriptions.portalUrl, validPortal);
  assert.equal(settingsPatch({ subscriptions: { portalUrl: null } })["subscriptions.portalUrl"], null);
  assert.ok(SETTING_FIELDS.has("subscriptions.portalUrl"));
  assert.ok(!SECRET_FIELDS.has("subscriptions.portalUrl"));
  assert.ok(SHOP_ENV.includes("SUBSCRIPTIONS_PORTAL_URL"));
  for (const bad of [
    "http://subs.example.com/portal",
    "javascript:alert(1)",
    "https://user:pass@subs.example.com/portal",
    "https://subs.example.com/portal#frag",
    "https://subs.example.com/portal\n",
    " https://subs.example.com/portal",
    "not-a-url",
    "https://subs.example.com/" + "a".repeat(2048),
  ]) {
    assert.equal(ignoredReason("subscriptions.portalUrl", bad), "invalid", bad);
    assert.equal(settingsFromEnv({ SUBSCRIPTIONS_PORTAL_URL: bad }).subscriptions.portalUrl, undefined, bad);
    assert.equal(expandSettings({ "subscriptions.portalUrl": bad }).subscriptions.portalUrl, undefined, bad);
    assert.throws(() => settingsPatch({ subscriptions: { portalUrl: bad } }), /Expected/, bad);
  }
});

test("the new card gateways seal server keys and accept only hex-decoded Authorize.Net signature keys", () => {
  for (const provider of ["nmi", "authorizenet", "paypal"]) {
    const patch = settingsPatch({ payments: { primary: provider }, [provider]: { environment: "sandbox" } });
    assert.equal(expandSettings(patch).payments.primary, provider);
  }
  for (const name of ["paypal.clientSecret", "nmi.securityKey", "nmi.webhookSigningKey", "authorizenet.transactionKey", "authorizenet.signatureKey"]) {
    const [group, field] = name.split(".");
    assert.ok(SECRET_FIELDS.has(name));
    assert.ok(!SETTING_FIELDS.has(name));
    assert.throws(() => settingsPatch({ [group]: { [field]: "private" } }), /Unknown public setting/);
    assert.equal(publicSettingsFields({ settings: { [name]: "private" }, currency: "USD", taxMode: "none" })[name], undefined);
  }
  const signature = "aF23".repeat(32);
  assert.equal(expandSettings({ "authorizenet.signatureKey": signature }).authorizenet.signatureKey, signature);
  for (const invalid of ["", signature.slice(1), "0" + signature, "g".repeat(128), signature + "\n"]) {
    assert.equal(ignoredReason("authorizenet.signatureKey", invalid), "invalid");
    assert.equal(expandSettings({ "authorizenet.signatureKey": invalid }).authorizenet.signatureKey, undefined);
    assert.equal(settingsFromEnv({ AUTHORIZENET_SIGNATURE_KEY: invalid }).authorizenet.signatureKey, undefined);
  }
});

test("fraud settings take only their listed values; the decline action is hold only (OD-4) and the pre-auth timeout is 300..3000 ms", () => {
  const allowed: Record<string, string[]> = {
    "signifyd.environment": ["sandbox", "production"], "nofraud.environment": ["sandbox", "production"],
    "fraud.provider": ["none", "signifyd", "nofraud"], "fraud.holdUntilDecision": ["false", "true", "0", "1"], "fraud.preAuthEnabled": ["false", "true", "0", "1"],
    "fraud.preAuthReview": ["allow_and_hold", "decline"], "fraud.preAuthFailMode": ["open", "closed"], "fraud.declineAction": ["hold_only"],
  };
  for (const [name, values] of Object.entries(allowed)) {
    assert.deepEqual(PAYMENT_SETTING_VALUES[name], values, name);
    for (const value of values) assert.equal(ignoredReason(name, value), null, `${name}=${value}`);
    for (const value of ["", "typo", "TRUE", "Production", " none", "cancel", "refund", "cancel_and_refund"]) assert.equal(ignoredReason(name, value), "invalid", `${name}=${value}`);
  }
  for (const value of ["300", "1500", "3000"]) assert.equal(ignoredReason("fraud.preAuthTimeoutMs", value), null, value);
  for (const value of ["299", "3001", "0", "-500", "1500.0", "01500", "1e3", " 1500", "", "abc", "30000"]) assert.equal(ignoredReason("fraud.preAuthTimeoutMs", value), "invalid", value);
  assert.equal(ignoredReason("fraud.preAuthTimeoutMs", 1500), "invalid");

  assert.ok(Object.values(expandSettings({ "fraud.declineAction": "cancel_and_refund", "fraud.preAuthTimeoutMs": "5000", "fraud.provider": "riskified" }).fraud).every((value) => value === undefined));
  assert.deepEqual(settingsFromEnv({ FRAUD_DECLINE_ACTION: "refund", FRAUD_PRE_AUTH_TIMEOUT_MS: "100", FRAUD_PROVIDER: "riskified", FRAUD_PRE_AUTH_FAIL_MODE: "half" }).fraud,
    { provider: undefined, holdUntilDecision: undefined, preAuthEnabled: undefined, preAuthTimeoutMs: undefined, preAuthReview: undefined, preAuthFailMode: undefined, declineAction: undefined });
  assert.equal(expandSettings({ "fraud.declineAction": "hold_only", "fraud.preAuthTimeoutMs": "300" }).fraud.declineAction, "hold_only");

  for (const name of ["signifyd.apiKey", "nofraud.apiKey", "nofraud.webhookSecret"]) {
    assert.ok(SECRET_FIELDS.has(name), name);
    assert.ok(!SETTING_FIELDS.has(name), name);
  }
  for (const group of ["signifyd", "nofraud", "fraud"] as const) assert.ok(ARCHWAY_SETTING_GROUPS.includes(group), group);
  for (const name of ["SIGNIFYD_API_KEY", "SIGNIFYD_ENVIRONMENT", "NOFRAUD_API_KEY", "NOFRAUD_WEBHOOK_SECRET", "NOFRAUD_ENVIRONMENT", "FRAUD_PROVIDER", "FRAUD_HOLD_UNTIL_DECISION",
    "FRAUD_PRE_AUTH_ENABLED", "FRAUD_PRE_AUTH_TIMEOUT_MS", "FRAUD_PRE_AUTH_REVIEW", "FRAUD_PRE_AUTH_FAIL_MODE", "FRAUD_DECLINE_ACTION"]) assert.ok(SHOP_ENV.includes(name), name);
});
