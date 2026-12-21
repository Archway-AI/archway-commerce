import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { FakeStripe, newCart, seedShop } from "../checkout/test-support.ts";
import { WriteError } from "../admin/input.ts";
import { TaxError } from "../tax/quote.ts";
import type { Tx } from "../db/client.ts";
import { stripeConnection } from "./events.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { paymentAccounts, shops } from "../db/schema.ts";
import {
  goLiveSwitchAccount, listActivePaymentAccounts, listActiveTaxAccounts, registerMerchantAccount,
  registerPaymentAccount, registerTaxAccount, resolveRoute, retirePaymentAccount, unretirePaymentAccount,
} from "./accounts.ts";
import { stripeMinimumMinor } from "../checkout/minimum.ts";
import type { CallOptions, StripePort } from "../checkout/stripe.ts";
import { noneTaxProvider, stripeTaxProvider } from "../tax/port.ts";
import { StubTaxRegistrations } from "../tax/registrations.ts";
import { notConfigured, stubTaxStatus } from "../tax/status.ts";
import { StripeGatewayAdapter } from "./stripe-adapter.ts";
import { paymentGatewayRegistry, paymentsFor, paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv, useSettingsSource } from "../shop/settings.ts";
import { isLivePaymentsAllowed, type Route } from "./port.ts";

test("an explicit deployment setting overrides Stripe-only legacy permission", () => {
  for (const provider of ["stripe", "braintree", "adyen"] as const) {
    const legacy = { ARCHWAY_ALLOW_LIVE_STRIPE: "1" };
    assert.equal(isLivePaymentsAllowed(provider, {}), false);
    assert.equal(isLivePaymentsAllowed(provider, legacy), provider === "stripe");
    assert.equal(isLivePaymentsAllowed(provider, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }), true);
    for (const denied of ["0", "", "true", " 1"]) {
      assert.equal(isLivePaymentsAllowed(provider, { ...legacy, ARCHWAY_ALLOW_LIVE_PAYMENTS: denied }), false);
    }
  }
});

test("gateway lookup is scoped to the shop and merchant child, including after credential rotation", (t) => {
  const route = { orgId: "shop", merchantAccountId: "child", accountId: "parent", paymentProvider: "stripe", live: false } as const;
  const gateway = new StripeGatewayAdapter(route, new FakeStripe());
  const rotated = new StripeGatewayAdapter(route, new FakeStripe());
  const settings = settingsFromEnv({});
  t.after(useSettingsSource(() => settings));
  const first = paymentsFromSettings(settings, {}, [gateway]).registry(route.orgId);
  assert.equal(first.get("child"), gateway);
  assert.equal(first.has("parent"), false);
  const current = paymentsFor("shop", {}, [rotated]);
  assert.equal(current.registry("shop").get("child"), rotated);
  assert.equal(first.get("child"), gateway);
  assert.throws(() => current.registry("other"), /different shop/);
  assert.throws(() => paymentGatewayRegistry("other", [gateway]), /different shop/);
  assert.throws(() => paymentGatewayRegistry("shop", [gateway, rotated]), /Duplicate/);
  const live = new StripeGatewayAdapter({ ...route, live: true }, new FakeStripe());
  assert.throws(() => paymentGatewayRegistry("shop", [live], {}), /disabled/);
});

const sqlState = (code: string) => (error: unknown) =>
  error instanceof Error && error.cause instanceof Error && "code" in error.cause && error.cause.code === code;

test("Stripe cutover switches both pointers and preserves sandbox history under the same principal", async (t) => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "account_cutover");
  const shopFixture = await seedShop(admin.db);
  const { orgId } = shopFixture;
  const cart = await newCart(shopFixture, [{ variant: shopFixture.A, quantity: 1 }]);
  const other = await seedShop(admin.db);
  const principal = { paymentProvider: "stripe", merchantRef: "acct_shared" } as const;
  const allowed = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };
  await withOrg(orgId, async () => {
    const sandbox = await registerPaymentAccount(db, orgId, { ...principal, live: false, accepting: true });
    const child = await registerMerchantAccount(db, orgId, { providerAccountId: sandbox.id, externalRef: principal.merchantRef });
    await db.update(shops).set({
      defaultPaymentProvider: "stripe", defaultPaymentAccountId: sandbox.id,
      walletPaymentProvider: "stripe", walletPaymentAccountId: sandbox.id,
    }).where(eq(shops.orgId, orgId));
    const original = await resolveRoute(db, orgId, "stripe");
    assert.deepEqual(original, {
      orgId, paymentProvider: "stripe", live: false, accountId: sandbox.id, merchantAccountId: child.id,
    });
    // Only fixtures dual-write in this phase. Historical sessions retain the sandbox child.
    await db.execute(sql`insert into base.cm__checkouts
      (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at,
       payment_provider, provider_account_id, merchant_account_id, stripe_session_id, provider_session_id)
      values (${orgId}, gen_random_uuid(), ${cart.id}, 1, 'CAD', 2000, '[]', now() + interval '1 hour',
       'stripe', ${sandbox.id}, ${child.id}, 'cs_test_session', 'cs_test_session')`);
    const live = await registerPaymentAccount(db, orgId, { ...principal, live: true });
    const activate = (liveAccountId: string, env = allowed, merchantRef: string = principal.merchantRef) =>
      goLiveSwitchAccount(db, orgId, { liveAccountId, merchantRef }, env);
    await assert.rejects(activate(sandbox.id), /unavailable/);
    await assert.rejects(activate(live.id), /No active merchant/);
    await assert.rejects(registerMerchantAccount(db, orgId, { providerAccountId: live.id, externalRef: "acct_wrong" }));
    const liveChild = await registerMerchantAccount(db, orgId, { providerAccountId: live.id, externalRef: principal.merchantRef });
    await assert.rejects(activate(live.id, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "0" }), /unavailable/);
    await assert.rejects(activate(live.id, allowed, "acct_wrong"), /unavailable/);
    const savedRoute = () => stripeConnection(db, orgId, false, { providerAccountId: sandbox.id, merchantAccountId: child.id });
    const cached = await savedRoute();
    assert.ok(cached);
    const transaction = db.transaction.bind(db);
    t.mock.method(db, "transaction", (run: (tx: Tx) => Promise<unknown>) => transaction(async tx => {
      await run(tx);
      throw new Error("rollback");
    }), { times: 1 });
    await assert.rejects(activate(live.id), /rollback/);
    assert.strictEqual(await savedRoute(), cached);
    assert.deepEqual(await resolveRoute(db, orgId, "stripe"), original);
    await activate(live.id);
    assert.notStrictEqual(await savedRoute(), cached);
    const [shop] = await db.select().from(shops).where(eq(shops.orgId, orgId));
    assert.equal(shop.defaultPaymentAccountId, live.id);
    assert.equal(shop.walletPaymentAccountId, live.id);
    const route = await resolveRoute(db, orgId, "stripe");
    assert.deepEqual(route, { orgId, paymentProvider: "stripe", live: true, accountId: live.id, merchantAccountId: liveChild.id });
    const saved = await db.execute(sql`select provider_account_id, merchant_account_id, provider_session_id
      from base.cm__checkouts where org_id = ${orgId} and stripe_session_id = 'cs_test_session'`);
    assert.deepEqual(saved.rows, [{ provider_account_id: sandbox.id, merchant_account_id: child.id, provider_session_id: "cs_test_session" }]);
    const historical = and(eq(paymentAccounts.orgId, orgId), eq(paymentAccounts.id, sandbox.id));
    const [previous] = await db.select().from(paymentAccounts).where(historical);
    assert.ok(previous.retiredAt);
    assert.equal(previous.accepting, false);
    await assert.rejects(db.update(paymentAccounts).set({ accepting: true }).where(historical), sqlState("23514"));
    await assert.rejects(registerPaymentAccount(db, orgId, { ...principal, live: false }), sqlState("23505"));
    const restored = await unretirePaymentAccount(db, orgId, sandbox.id);
    assert.equal(restored.id, original.accountId);
    assert.equal(restored.accepting, true);
    assert.equal(restored.retiredAt, null);
    assert.deepEqual(await resolveRoute(db, orgId, "stripe"), route);
    await retirePaymentAccount(db, orgId, live.id);
    await assert.rejects(resolveRoute(db, orgId, "stripe"), /Missing/);
    assert.equal((await unretirePaymentAccount(db, orgId, live.id)).accepting, false);
    assert.deepEqual(await listActivePaymentAccounts(db, orgId), [restored]);
  });
  await withOrg(other.orgId, async () => {
    assert.deepEqual(await listActivePaymentAccounts(db, other.orgId), []);
    await assert.rejects(registerPaymentAccount(db, other.orgId, { ...principal, live: true }), sqlState("23505"));
  });
});

test("Braintree chooses exactly one child per currency and region independently of tax", async (t) => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "account_route");
  const { orgId } = await seedShop(admin.db);
  const other = await seedShop(admin.db);
  await withOrg(orgId, async () => {
    const parent = await registerPaymentAccount(db, orgId, {
      paymentProvider: "braintree", merchantRef: "merchant", live: false, accepting: true,
    });
    for (const [currency, region] of [["USD", "US"], ["EUR", "EU"], ["GBP", "GB"]]) {
      const child = await registerMerchantAccount(db, orgId, {
        providerAccountId: parent.id, currency, region, externalRef: currency,
      });
      const route = await resolveRoute(db, orgId, "braintree", currency, region);
      assert.equal(route.accountId, parent.id);
      assert.equal(route.merchantAccountId, child.id);
      assert.ok(Object.isFrozen(route));
    }
    await assert.rejects(resolveRoute(db, orgId, "braintree", "EUR", "US"), /Missing/);
    await assert.rejects(resolveRoute(db, orgId, "braintree"), /Missing/);
    await registerMerchantAccount(db, orgId, {
      providerAccountId: parent.id, currency: "EUR", region: "EU", externalRef: "other-eur",
    });
    await assert.rejects(resolveRoute(db, orgId, "braintree", "EUR", "EU"), /ambiguous/);
    const tax = await registerTaxAccount(db, orgId, { taxProvider: "stripe_tax", accountRef: "tax" });
    await registerTaxAccount(db, orgId, { taxProvider: "avalara", accountRef: "disabled", active: false });
    assert.deepEqual(await listActiveTaxAccounts(db, orgId), [tax]);
    assert.deepEqual(await listActiveTaxAccounts(admin.db, other.orgId), []);
    await assert.rejects(resolveRoute(admin.db, other.orgId, "braintree", "USD", "US"), /Missing/);
  });
});

test("restoring a replaced connection returns a conflict and keeps its replacement active", async (t) => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "restore_conflict");
  const { orgId } = await seedShop(admin.db);
  await withOrg(orgId, async () => {
    const connect = (merchantRef: string) => registerPaymentAccount(db, orgId, {
      paymentProvider: "stripe", merchantRef, live: false, accepting: true,
    });
    const original = await connect("original");
    await retirePaymentAccount(db, orgId, original.id);
    const replacement = await connect("replacement");
    await assert.rejects(unretirePaymentAccount(db, orgId, original.id),
      error => error instanceof WriteError && error.status === 409);
    assert.deepEqual(await listActivePaymentAccounts(db, orgId), [replacement]);
  });
});

test("a different wallet provider must be live before switching the primary", async (t) => {
  const { admin, app: { db } } = await restrictedTestDatabase(t, "wallet_cutover");
  const { orgId } = await seedShop(admin.db);
  await withOrg(orgId, async () => {
    const wallet = await registerPaymentAccount(db, orgId, {
      paymentProvider: "braintree", merchantRef: "sandbox", live: false, accepting: true,
    });
    await registerMerchantAccount(db, orgId, { providerAccountId: wallet.id, externalRef: "test" });
    const primary = await registerPaymentAccount(db, orgId, {
      paymentProvider: "stripe", merchantRef: "acct_primary", live: true,
    });
    await registerMerchantAccount(db, orgId, { providerAccountId: primary.id, externalRef: primary.merchantRef });
    const activate = ({ id, merchantRef }: { id: string; merchantRef: string }) =>
      goLiveSwitchAccount(db, orgId, { liveAccountId: id, merchantRef }, { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" });
    await activate(primary);
    await db.update(shops).set({
      walletPaymentProvider: "braintree", walletPaymentAccountId: wallet.id,
    }).where(eq(shops.orgId, orgId));
    await assert.rejects(activate(primary), /Live wallet account unavailable/);
    const liveWallet = await registerPaymentAccount(db, orgId, {
      paymentProvider: "braintree", merchantRef: "production", live: true,
    });
    await registerMerchantAccount(db, orgId, { providerAccountId: liveWallet.id, externalRef: "wallet" });
    await activate(liveWallet);
    const [shop] = await db.select().from(shops).where(eq(shops.orgId, orgId));
    assert.equal(shop.defaultPaymentProvider, "stripe");
    assert.equal(shop.defaultPaymentAccountId, primary.id);
    assert.equal(shop.walletPaymentProvider, "braintree");
    assert.equal(shop.walletPaymentAccountId, liveWallet.id);
    await activate(primary);
    assert.equal((await resolveRoute(db, orgId, "braintree")).accountId, liveWallet.id);
    assert.equal((await resolveRoute(db, orgId, "stripe")).accountId, primary.id);
  });
});

const options: CallOptions = { timeoutMs: 800, retries: 0 };
const route: Route = { paymentProvider: "stripe", orgId: "org", accountId: "parent", merchantAccountId: "child", live: false };
const refund = { key: "refund-key", paymentId: "pi_1", amount: { minor: 150n, currency: "CAD" } };

test("Stripe freezes a copy of its route and refuses live dispatch after authorization changes", async () => {
  const source = { ...route, live: true };
  const stripe = new FakeStripe();
  const env = { ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" };
  const gateway = new StripeGatewayAdapter(source, stripe, env);
  source.live = false;
  assert.equal(gateway.route.live, true);
  assert.ok(Object.isFrozen(gateway.route));
  assert.throws(() => Object.assign(gateway, { route }));
  assert.throws(() => new StripeGatewayAdapter({ ...route, paymentProvider: "adyen" }, stripe));
  assert.equal(gateway.minimum("CAD", "USD"), stripeMinimumMinor("CAD", "USD"));
  assert.equal(gateway.minimum("ZZZ", "USD"), null);
  env.ARCHWAY_ALLOW_LIVE_PAYMENTS = "0";
  assert.deepEqual(await gateway.refund(refund, options), { ok: false, error: { kind: "provider", code: "configuration", unknown: false } });
  assert.equal(stripe.refundCalls.length, 0);
});

test("Stripe validates deadlines, never retries a write, and passes the refund key and bounded options", async () => {
  const stripe = new FakeStripe();
  const port: StripePort = stripe;
  const gateway = new StripeGatewayAdapter(route, port);
  const createRefund = stripe.createRefund.bind(stripe);
  const calls: CallOptions[] = [];
  port.createRefund = async (params, key, o) => {
    calls.push(o);
    return createRefund(params, key);
  };
  for (const o of [{ ...options, retries: 1 as const }, ...[0, -1, 0.5, Infinity, NaN].map(timeoutMs => ({ ...options, timeoutMs }))]) {
    assert.deepEqual(await gateway.refund(refund, o), { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
  }
  assert.equal(calls.length, 0);
  stripe.refundFault = "timeout_after";
  assert.deepEqual(await gateway.refund(refund, options), { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].retries, 0);
  assert.ok(calls[0].timeoutMs > 0 && calls[0].timeoutMs <= options.timeoutMs);
  assert.deepEqual(await gateway.refund(refund, options), {
    ok: true, value: { id: "re_test_1", paymentId: "pi_1", amount: refund.amount, status: "succeeded" },
  });
  assert.deepEqual(stripe.refundCalls, [{ params: { payment_intent: "pi_1", amount: 150 }, key: refund.key, id: "re_test_1" }]);
  stripe.createRefund = async () => { throw Object.assign(new Error("buyer@example.test"), { type: "StripeCardError", decline_code: "insufficient_funds" }); };
  assert.deepEqual(await gateway.refund(refund, options), { ok: false, error: { kind: "decline", code: "funds", final: true } });
});

test("Stripe retries one safe read, checks org and mode, and expires only open sessions", async () => {
  const stripe: StripePort = new FakeStripe();
  let reads = 0;
  let status: "open" | "expired" = "open";
  const session = { id: "cs", livemode: false, metadata: { org_id: "org", checkout_id: "checkout" }, amount_total: 150, currency: "cad" };
  stripe.retrieveSession = async () => {
    if (++reads === 1) throw new Error("buyer@example.test");
    return { ...session, status, payment_status: "unpaid" };
  };
  stripe.expireSession = async () => { status = "expired"; };
  const gateway = new StripeGatewayAdapter(route, stripe);
  const open = await gateway.retrieveSessionStatus("cs", { ...options, retries: 1 });
  assert.equal(reads, 2);
  assert.ok(open.ok);
  assert.equal(open.value.state, "open");
  assert.deepEqual(open.value.amount, refund.amount);
  assert.deepEqual(await gateway.expireSession({ key: "expire", sessionId: "cs" }, options), { ok: true, value: { ...open.value, state: "expired" } });
  assert.equal(status, "expired");
  session.livemode = true;
  assert.equal((await gateway.retrieveSessionStatus("cs", options)).ok, false);
  session.livemode = false;
  session.metadata.org_id = "another";
  assert.equal((await gateway.retrieveSessionStatus("cs", options)).ok, false);
  assert.deepEqual(await gateway.submitEvidence({ key: "evidence", disputeId: "dp", fileRefs: [] }, options),
    { ok: false, error: { kind: "provider", code: "unsupported", unknown: false } });
});

const quote = {
  key: "taxcalc-order", scope: "order", currency: "CAD", shippingMinor: 0n, exempt: false,
  lines: [{ reference: "sku", amountMinor: 1000n, quantity: 1 }],
  address: { country: "CA", state: "ON", postalCode: "M5V 2T6", city: null, line1: null, line2: null },
};
const sale = { key: "sale", orderId: "order", snapshotId: "snapshot", calculationId: null };
const credit = { key: "credit", transactionId: "tax_sale_order", refundId: "refund", currency: "CAD",
  lines: [{ lineId: "sku", netMinor: 1000n, ownTaxMinor: 0n, taxMinor: 130n }] };

test("explicit none needs no Stripe client or address", async () => {
  const zero = { ok: true, value: { transactionId: null, taxMinor: 0n } };
  assert.deepEqual(await noneTaxProvider.calculateTax({ ...quote, address: null }, options), { ok: true, value: { calculationId: null, taxMinor: 0n, expiresAt: null } });
  assert.deepEqual(await noneTaxProvider.commitSaleTax(sale, options), zero);
  assert.deepEqual(await noneTaxProvider.reverseTax(credit, options), zero);
  assert.deepEqual(await noneTaxProvider.getTaxStatus(options), { ok: true, value: { state: "off", reasonCode: null } });
});

test("Stripe Tax projects readiness, manages registrations, and books the quoted sale and line reversal", async () => {
  const stripe = new FakeStripe();
  stripe.taxRateBps = 1300;
  const ready = stubTaxStatus({ configured: true, livemode: false, registrations: [], registrationsTruncated: false,
    settings: { status: "active", missingFields: [], headOffice: null, defaultTaxBehavior: null, defaultTaxCode: null, provider: null } });
  const tax = stripeTaxProvider(stripe, ready, new StubTaxRegistrations());
  assert.deepEqual(await tax.getTaxStatus(options), { ok: true, value: { state: "ready", reasonCode: null } });
  const added = await tax.manageRegistrations!({ op: "add", key: "add", input: { country: "CA" } }, options);
  assert.ok(added.ok);
  assert.deepEqual(await tax.manageRegistrations!({ op: "list", key: "list", filter: "all" }, options), added);
  await tax.commitSaleTax(sale, options);
  assert.equal(stripe.taxSales.size, 0);
  const result = await tax.calculateTax(quote, options);
  assert.ok(result.ok);
  assert.equal(result.value.taxMinor, 130n);
  assert.deepEqual(await tax.commitSaleTax({ ...sale, calculationId: result.value.calculationId }, options),
    { ok: true, value: { transactionId: credit.transactionId, taxMinor: 130n } });
  assert.equal((await tax.reverseTax(credit, options)).ok, true);
  assert.equal(stripe.taxReversals[0].reference, `refund-${credit.refundId}`);
  assert.equal(stripe.taxReversals[0].key, credit.key);
  assert.deepEqual(stripe.taxReversals[0].lines, [{ reference: "sku", amountMinor: 1000, taxMinor: 130 }]);
});

test("Stripe Tax reports blocked settings and strips provider errors without returning zero tax", async () => {
  const stripe = new FakeStripe();
  const tax = stripeTaxProvider(stripe, notConfigured, new StubTaxRegistrations());
  assert.deepEqual(await tax.getTaxStatus(options), { ok: true, value: { state: "blocked", reasonCode: "not_configured" } });
  stripe.calculateTax = async () => { throw new Error("buyer@example.test"); };
  const unavailable = { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } };
  assert.deepEqual(await tax.calculateTax(quote, options), unavailable);
  const failed = stripeTaxProvider(stripe, { read: async () => { throw new Error("buyer@example.test"); } }, new StubTaxRegistrations());
  assert.deepEqual(await failed.getTaxStatus(options), unavailable);
});

test("Stripe Tax rejects invalid quotes without exposing customer details", async () => {
  const stripe = new FakeStripe();
  const tax = stripeTaxProvider(stripe, notConfigured, new StubTaxRegistrations());
  const invalid = { ok: false, error: { kind: "provider", code: "invalid", unknown: false } };
  assert.deepEqual(await tax.calculateTax({ ...quote, address: null }, options), invalid);
  for (const code of ["NO_STRIPE", "NO_ADDRESS", "NOT_RECALCULABLE"] as const) {
    stripe.calculateTax = async () => { throw new TaxError(code, "buyer@example.test"); };
    assert.deepEqual(await tax.calculateTax(quote, options), code === "NO_STRIPE"
      ? { ok: false, error: { kind: "provider", code: "configuration", unknown: false } }
      : invalid);
  }
  for (const fields of [{ type: "StripeInvalidRequestError" }, { statusCode: 400 }, { statusCode: 422 }]) {
    stripe.calculateTax = async () => { throw Object.assign(new Error("buyer@example.test"), fields); };
    assert.deepEqual(await tax.calculateTax(quote, options), invalid);
  }
});

test("Stripe Tax preserves uncertain writes on conflicts and reports configuration failures", async () => {
  const stripe = new FakeStripe();
  const tax = stripeTaxProvider(stripe, notConfigured, new StubTaxRegistrations());
  for (const [fields, code] of [
    [{ statusCode: 409 }, "conflict"],
    [{ type: "StripeIdempotencyError", statusCode: 400 }, "conflict"],
    [{ statusCode: 401 }, "configuration"],
    [{ statusCode: 403 }, "configuration"],
    [{ type: "StripeAuthenticationError", statusCode: 400 }, "configuration"],
    [{ type: "StripePermissionError", statusCode: 400 }, "configuration"],
  ] as const) {
    const fail = async () => { throw Object.assign(new Error("buyer@example.test"), fields); };
    stripe.calculateTax = fail;
    stripe.recordTax = fail;
    stripe.reverseTax = fail;
    const expected = { ok: false, error: { kind: "provider", code, unknown: code === "conflict" } };
    assert.deepEqual(await tax.calculateTax(quote, options), expected);
    assert.deepEqual(await tax.commitSaleTax({ ...sale, calculationId: "taxcalc_1" }, options), expected);
    assert.deepEqual(await tax.reverseTax(credit, options), expected);
  }
});

test("Stripe Tax distinguishes transient quote failures without exposing customer details", async () => {
  const stripe = new FakeStripe();
  const tax = stripeTaxProvider(stripe, notConfigured, new StubTaxRegistrations());
  for (const [fields, code] of [[{ statusCode: 429 }, "rate"], [{ code: "ETIMEDOUT" }, "timeout"],
    [{ statusCode: 503 }, "unavailable"], [{ code: "ECONNRESET" }, "unavailable"]] as const) {
    stripe.calculateTax = async () => { throw Object.assign(new Error("buyer@example.test"), fields); };
    assert.deepEqual(await tax.calculateTax(quote, options),
      { ok: false, error: { kind: "retryable", code, outcome: "unknown" } });
  }
});
