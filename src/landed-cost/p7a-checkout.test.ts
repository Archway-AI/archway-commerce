import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { checkInvariants } from "../checkout/invariants.ts";
import { CheckoutRefused, startCheckout } from "../checkout/start.ts";
import { testApp, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { carts, checkouts, landedCostOperations, landedCostQuotes, locations, orders, shops, taxOperations, variants } from "../db/schema.ts";
import { createMarket } from "../markets/admin.ts";
import { sumMinor, minorAsNumber } from "../money/money.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import { FakeBraintree } from "../payments/fake-braintree.ts";
import { checkoutDepsFor } from "../checkout/config.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { expandSettings, settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { withLandedCostPort } from "./provider.ts";
import { verifyPrePaymentLandedCost, landedMinor } from "./service.ts";
import { paidDdp, zonosCart } from "./test-support.ts";

describe("DDP checkout through the payment boundary", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("p7aco"); });
  after(async () => { await t.drop(); });

  test("Stripe charges the three components once and prepares commit without a tax operation", async () => {
    const { order, stripe } = await paidDdp(t.db);
    const [c] = await t.db.select().from(checkouts).where(eq(checkouts.orgId, order.orgId));
    assert.equal(c.landedCostMode, "ddp");
    assert.equal(c.taxMode, "none");
    assert.equal(c.taxMinor, 0n);
    assert.equal(order.taxMinor, 0n);
    assert.equal(order.landedCostQuoteId, c.landedCostQuoteId);
    assert.equal(order.totalMinor, sumMinor([2500n, landedMinor(order)]));
    assert.equal(order.stripeAmountTotalMinor, order.totalMinor);
    const { params } = stripe.last();
    assert.equal(params.automatic_tax, undefined);
    assert.equal(params.line_items?.at(-1)?.price_data?.unit_amount, minorAsNumber(landedMinor(order)));
    assert.deepEqual(await t.db.select().from(taxOperations).where(eq(taxOperations.orgId, order.orgId)), []);
    const [op] = await t.db.select().from(landedCostOperations).where(eq(landedCostOperations.orderId, order.id));
    assert.deepEqual([op.operation, op.state], ["commit", "prepared"]);
  });

  test("domestic tax remains enabled, DDP skips Stripe Tax, fallback DAP discloses and collects nothing, fail-closed rolls back", async () => {
    for (const mode of ["domestic", "ddp", "dap", "refused"]) {
      const { shop: { orgId }, port, cart, deps, stripe, fake } = await zonosCart(t.db);
      await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
      if (mode === "domestic") await t.db.update(locations).set({ address: { countryCode: "CA" } }).where(eq(locations.orgId, orgId));
      if (mode === "dap" || mode === "refused") fake.failNext = 500;
      const settings = expandSettings({ "landedCost.failMode": mode === "dap" ? "fallback_dap" : "fail_closed" });
      const start = () => withShopSettings(orgId, settings, () => withLandedCostPort(port, () => startCheckout(t.db, deps, cart.token, cart.key)));
      if (mode === "refused") {
        await assert.rejects(start(), { reason: "landed_cost_unavailable" });
        assert.deepEqual(await t.db.select().from(checkouts).where(eq(checkouts.orgId, orgId)), []);
        assert.equal(stripe.sessions.size, 0);
        continue;
      }
      const result = await start();
      assert.equal(result.kind, "page");
      const c = result.checkout;
      assert.equal(c.landedCostMode, mode === "domestic" ? null : mode);
      assert.equal(c.taxMode, mode === "ddp" ? "none" : "stripe_tax");
      assert.equal(fake.calls, mode === "domestic" ? 0 : 1);
      if (mode !== "ddp") assert.equal(c.totalMinor, 2500n);
      if (mode === "dap") {
        const submit = stripe.last().params.custom_text?.submit;
        assert.ok(submit);
        assert.match(submit.message, /collected on delivery/);
      }
    }
    assert.deepEqual(await checkInvariants(t.pool), []);
  });

  test("a Canadian shop shipping from the US to Canada quotes DDP", async () => {
    const { shop: { orgId }, port, cart, deps, fake } = await zonosCart(t.db);
    await t.db.update(shops).set({ country: "CA" }).where(eq(shops.orgId, orgId));
    const page = await withLandedCostPort(port, () => startCheckout(t.db, deps, cart.token, cart.key));
    assert.equal(page.kind, "page");
    assert.equal(page.checkout.landedCostMode, "ddp");
    assert.equal(fake.calls, 1);
  });

  test("domestic checkout ignores a missing origin country", async () => {
    const { shop: { orgId }, port, cart, deps, fake } = await zonosCart(t.db);
    await t.db.update(shops).set({ country: "CA" }).where(eq(shops.orgId, orgId));
    await t.db.update(locations).set({ address: {} }).where(eq(locations.orgId, orgId));
    const page = await withLandedCostPort(port, () => startCheckout(t.db, deps, cart.token, cart.key));
    assert.equal(page.kind, "page");
    assert.equal(page.checkout.landedCostMode, null);
    assert.equal(fake.calls, 0);
  });

  test("silent DAP needs only a destination country", async () => {
    const { shop: { orgId }, port, cart, deps, fake } = await zonosCart(t.db);
    await t.db.update(carts).set({ deliveryAddress: { countryCode: "CA" } }).where(eq(carts.id, cart.id));
    const settings = expandSettings({ "landedCost.ddpCountries": "GB", "landedCost.nonDdpPolicy": "dap_silent" });
    const page = await withShopSettings(orgId, settings, () => withLandedCostPort(port, () => startCheckout(t.db, deps, cart.token, cart.key)));
    assert.equal(page.kind, "page");
    assert.equal(page.checkout.landedCostMode, "dap");
    assert.equal(fake.calls, 0);
  });

  for (const problem of ["country-only address", "missing origin", "converted currency"]) {
    for (const failMode of ["fail_closed", "fallback_dap"]) test(`DDP with ${problem} honors ${failMode} before quoting`, async () => {
      const { shop: { orgId }, port, cart, deps, fake, stripe } = await zonosCart(t.db);
      if (problem === "country-only address") {
        await t.db.update(carts).set({ deliveryAddress: { countryCode: "CA" } }).where(eq(carts.id, cart.id));
      } else if (problem === "missing origin") {
        await t.db.update(locations).set({ address: {} }).where(eq(locations.orgId, orgId));
      } else {
        await t.db.update(shops).set({ currency: "USD" }).where(eq(shops.orgId, orgId));
        await t.db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, orgId));
        const { market } = await withTx(t.db, tx => createMarket(tx, orgId, {
          name: "Canada", countries: ["CA"], currency: "CAD", exchangeRate: { rate: "1.36", source: "test" },
        }));
        await t.db.update(carts).set({ marketId: market.uuid }).where(eq(carts.id, cart.id));
      }
      const settings = expandSettings({ "landedCost.failMode": failMode });
      const start = () => withShopSettings(orgId, settings, () => withLandedCostPort(port, () => startCheckout(t.db, deps, cart.token, cart.key)));
      if (failMode === "fail_closed") {
        await assert.rejects(start(), { reason: "landed_cost_unavailable" });
        assert.equal(stripe.sessions.size, 0);
      } else {
        const page = await start();
        assert.equal(page.kind, "page");
        assert.equal(page.checkout.landedCostMode, "dap");
        const [c] = await t.db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
        assert.equal(c.landedCostQuoteId, null);
        if (problem === "converted currency") assert.deepEqual([c.shopCurrency, c.currency], ["USD", "CAD"]);
      }
      assert.equal(fake.calls, 0);
    });
  }

  for (const failMode of ["fail_closed", "fallback_dap"]) test(`expired DDP refuses confirmation under ${failMode}, then appends a fresh quote`, async () => {
    const { shop: { orgId }, port, cart, deps, fake } = await zonosCart(t.db);
    const settings = expandSettings({ "landedCost.failMode": failMode });
    await withShopSettings(orgId, settings, () => withLandedCostPort(port, async () => {
      const page = await startCheckout(t.db, deps, cart.token, cart.key);
      assert.equal(page.kind, "page");
      const { checkoutId } = page.checkout;
      const [initial] = await t.db.select().from(landedCostQuotes).where(eq(landedCostQuotes.orgId, orgId));
      await t.db.update(landedCostQuotes).set({ expiresAt: new Date(0) }).where(eq(landedCostQuotes.id, initial.id));
      fake.failNext = 500;
      await assert.rejects(withTx(t.db, tx => verifyPrePaymentLandedCost(tx, orgId, checkoutId)),
        e => e instanceof CheckoutRefused && e.reason === "landed_cost_unavailable");
      const app = testApp(t.db, deps);
      const confirm = () => app.request(`/checkouts/cn/${cart.token}/confirm`, { method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" }, body: JSON.stringify({ key: cart.key, sessionId: page.sessionId }) });
      fake.failNext = 500;
      const rejected = await confirm();
      assert.equal(rejected.status, 409);
      assert.deepEqual(await rejected.json(), { error: "landed_cost_unavailable" });
      const [frozen] = await t.db.select().from(checkouts).where(eq(checkouts.id, checkoutId));
      assert.equal(frozen.landedCostMode, "ddp");
      assert.equal(frozen.landedCostQuoteId, initial.id);
      assert.equal((await confirm()).status, 200);
      const [fresh] = await t.db.select().from(checkouts).where(eq(checkouts.id, checkoutId));
      assert.notEqual(fresh.landedCostQuoteId, initial.id);
      assert.equal(fresh.totalMinor, frozen.totalMinor);
      assert.equal((await confirm()).status, 200);
      assert.equal((await t.db.select().from(landedCostQuotes).where(eq(landedCostQuotes.orgId, orgId))).length, 2);
    }));
  });

  test("a token gateway charges the DDP total from the frozen checkout", async () => {
    const { db } = t;
    const { shop: { orgId }, port, cart } = await zonosCart(db);
    const credentials = { merchantId: "fake_merchant", merchantAccountId: "fake_cad", privateKey: "fake_private", publicKey: "fake_public", environment: "sandbox" as const };
    const account = await registerPaymentAccount(db, orgId, { paymentProvider: "braintree", merchantRef: credentials.merchantId, live: false, accepting: true });
    const child = await registerMerchantAccount(db, orgId, { providerAccountId: account.id, externalRef: credentials.merchantAccountId, currency: "CAD" });
    await db.update(shops).set({ defaultPaymentProvider: "braintree", defaultPaymentAccountId: account.id }).where(eq(shops.orgId, orgId));
    const route = { paymentProvider: "braintree" as const, orgId, accountId: account.id, merchantAccountId: child.id, live: false };
    const fake = new FakeBraintree(credentials.merchantAccountId, "CAD");
    const gateway = braintreeGateway(db, route, credentials, { gateway: fake });
    const settings = { ...settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "braintree", CHECKOUT_SHIPPING_COUNTRIES: "CA" }), braintree: credentials };
    const app = testApp(db, { ...checkoutDepsFor({}, settings, paymentsFromSettings(settings, {}, [gateway])), paymentsShop: orgId });
    const path = `/checkouts/cn/${cart.token}`;
    const page = await withLandedCostPort(port, () => app.request(`${path}?key=${cart.key}`));
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Duties and import taxes included/);
    const [c] = await db.select().from(checkouts).where(eq(checkouts.orgId, orgId));
    const confirmed = await app.request(path + "/confirm", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify({ key: cart.key, sessionId: c.providerSessionId, revision: `${c.providerSessionId}.${c.version}`, email: "buyer@example.org", nonce: fake.nonce("card") }) });
    assert.equal(confirmed.status, 200);
    const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    assert.equal(order.providerAmountTotalMinor, c.totalMinor);
    assert.equal(order.totalMinor, sumMinor([2500n, landedMinor(c)]));
    assert.equal(order.holdReason, null);
    assert.deepEqual(await checkInvariants(t.pool), []);
  });
});
